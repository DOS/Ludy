// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive test suite for Initiative 4L-3 (issue #13009):
// 1. Static Hermes safety, SPDX, zero em dashes, zero hardcoded hex colors, Vy-only compliance,
//    and runtime.ts session-wipe / fan-out wiring guards.
// 2. Pure model tests: 8 Vietnam SME templates, smart recommender, non-destructive note scaffold
//    builder (honoring NOTES_BODY_MAX), linear-time PII/UUID/token scrubber, 60-second Weekly
//    Executive Summary calculator, and deterministic 0-100 Call Quality Scorecard rubric.
// 3. Tenant-scoped offline cache isolation, chunking (<= 1600 UTF-8 bytes), LRU max 50 meetings,
//    600-char coaching note cap, 7-day TTL + 5-min future clock-skew guard, transcript redaction
//    invalidation, clearEpoch fencing, and bindScorecardCacheSessionWipe.
// 4. Component rendering & interaction tests for MobileSmeTemplatePickerCard and MobileCallScorecardCard.

import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import type { SharePort } from '../src/platform/share.ts';
import { hasLoneSurrogate } from '../src/screens/meetings/hermes-unicode.ts';
import type { DigestFacts, MeetingResults, MeetingTranscriptSegment } from '../src/screens/meetings/model.ts';
import {
  appendPendingMomentNote,
  flushDraftIntoPendingNotes,
  MEETING_SUMMARY_TEMPLATES,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
} from '../src/screens/meetings/recording-model.ts';
import {
  bindScorecardCacheSessionWipe,
  createScorecardOfflineCache,
  SCORECARD_CACHE_MAX_CHUNK_BYTES,
  SCORECARD_CACHE_MAX_FUTURE_SKEW_MS,
  SCORECARD_CACHE_MAX_MEETINGS,
  SCORECARD_CACHE_MAX_NOTE_LEN,
  SCORECARD_CACHE_TTL_MS,
} from '../src/screens/meetings/scorecard-offline-cache.ts';
import {
  buildScorecardTranscriptSignature,
  buildSmeTemplateNoteScaffold,
  computeCallScorecard,
  computeWeeklyExecutiveSummary,
  containsWholePhrase,
  countCodePoints,
  foldVietnameseAscii,
  formatCallScorecardShareText,
  parseSmeScaffoldSections,
  prefillCueIntoNoteDraft,
  readScorecardLinksFromQueryClient,
  recommendSmeQuickTemplate,
  SCORECARD_ALL_CRITERION_IDS,
  scrubExecutiveShareLine,
  scrubExecutiveShareText,
  selectDefaultScorecardRubric,
  subscribeScorecardLinksCache,
  SME_QUICK_TEMPLATES,
  type ScorecardManualOverride,
  type SmeQuickTemplateId,
} from '../src/screens/meetings/sme-templates-scorecard-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER_A = 'https://api.example.test';
const SERVER_B = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000901';
const MEETING_2 = '00000000-0000-4000-8000-000000000902';

function makeMemoryKeyValue(): { kv: KeyValue; raw: Map<string, string> } {
  const raw = new Map<string, string>();
  const kv: KeyValue = {
    get: async (key) => raw.get(key) ?? null,
    set: async (key, value) => {
      raw.set(key, value);
    },
    remove: async (key) => {
      raw.delete(key);
    },
  };
  return { kv, raw };
}

function makeFakeSession(initial?: {
  status?: SessionState['status'];
  serverUrl?: string;
  orgSlug?: string;
  userId?: string | null;
}) {
  const listeners = new Set<() => void>();
  let state: SessionState =
    initial?.status === 'signed-out'
      ? { status: 'signed-out', notice: null }
      : {
          status: 'active',
          serverUrl: initial?.serverUrl ?? SERVER_A,
          orgSlug: initial?.orgSlug ?? ORG_A,
        };
  let boundUserId: string | null =
    initial?.userId !== undefined ? initial.userId : USER_A;

  return {
    state: () => state,
    boundUserId: () => boundUserId,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: { state: SessionState; userId?: string | null }) {
      state = next.state;
      if (next.userId !== undefined) boundUserId = next.userId;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Static Guardrails: Hermes, SPDX, Em Dash, Hex Colors, Vy-Only, Runtime Wiring
// ---------------------------------------------------------------------------

describe('Initiative 4L-3 static guardrails & wiring (#13009)', () => {
  const newSourceFiles = [
    'src/screens/meetings/sme-templates-scorecard-model.ts',
    'src/screens/meetings/scorecard-offline-cache.ts',
    'src/screens/meetings/MobileSmeTemplatePickerCard.tsx',
    'src/screens/meetings/MobileCallScorecardCard.tsx',
  ] as const;

  const editedSourceFiles = [
    'src/runtime.ts',
    'src/screens/meetings/RecordMeetingScreen.tsx',
    'src/screens/meetings/WeeklyDigestView.tsx',
    'src/screens/meetings/MeetingDetailScreen.tsx',
  ] as const;

  const forbiddenRegexTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  const forbiddenCoworkerChat = [
    'Hỏi Ly',
    'Hỏi Uy',
    'Hỏi Dy',
    'Hỏi My',
    'Hỏi Ty',
  ] as const;

  it('enforces SPDX, Hermes-safe regexes, zero em dashes, zero contract imports, and Vy-only across all touched files', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const rel of [...newSourceFiles, ...editedSourceFiles]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.split('\n')[0], `${rel} must carry SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenRegexTokens) {
        expect(src, `${rel} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${rel} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${rel} must not import contract package`).not.toContain(forbiddenContract);
      for (const phrase of forbiddenCoworkerChat) {
        expect(src, `${rel} must stay Vy-only (no ${phrase})`).not.toContain(phrase);
      }
    }
  });

  it('enforces palette-only styling (zero hardcoded hex colors) and minHeight: 48 in new TSX cards', () => {
    const hexColorRe = /["'`]#[0-9a-fA-F]{3,8}["'`]/;
    for (const rel of [
      'src/screens/meetings/MobileSmeTemplatePickerCard.tsx',
      'src/screens/meetings/MobileCallScorecardCard.tsx',
    ]) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src, `${rel} must use usePalette() without hardcoded hex`).not.toMatch(hexColorRe);
      expect(src, `${rel} must enforce 48px touch targets`).toContain('minHeight: 48');
      expect(src, `${rel} must use usePalette`).toContain('usePalette()');
    }
  });

  it('wires scorecardOfflineCache registration, session wipe, and meetingsCache fan-out in runtime.ts', () => {
    const runtimeSrc = readFileSync(join(MOBILE_ROOT, 'src/runtime.ts'), 'utf8');
    expect(runtimeSrc).toContain('createScorecardOfflineCache(secureKeyValue)');
    expect(runtimeSrc).toContain('registerScorecardOfflineCache(scorecardOfflineCache)');
    expect(runtimeSrc).toContain('bindScorecardCacheSessionWipe(session, scorecardOfflineCache)');
    expect(runtimeSrc).toContain('scorecardOfflineCache.evictMeeting(');
    expect(runtimeSrc).toContain('scorecardOfflineCache.clearScope(params)');
    expect(runtimeSrc).toContain('scorecardOfflineCache.clear()');
  });

  it('mounts MobileSmeTemplatePickerCard in RecordMeetingScreen and MobileCallScorecardCard below SpeakingStyleCard', () => {
    const recordSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/RecordMeetingScreen.tsx'),
      'utf8',
    );
    expect(recordSrc).toContain('<MobileSmeTemplatePickerCard');

    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );
    const styleIdx = detailSrc.indexOf('<SpeakingStyleCard');
    const scorecardIdx = detailSrc.indexOf('<MobileCallScorecardCard');
    expect(styleIdx).toBeGreaterThan(0);
    expect(scorecardIdx).toBeGreaterThan(styleIdx);
  });
});

// ---------------------------------------------------------------------------
// 2. Pure Model Tests
// ---------------------------------------------------------------------------

describe('Vietnam SME Quick Templates & Smart Recommender (#13009)', () => {
  it('defines all 8 Vietnam SME templates mapped strictly to BuiltInSummaryTemplate', () => {
    expect(SME_QUICK_TEMPLATES).toHaveLength(8);
    const ids = SME_QUICK_TEMPLATES.map((t) => t.id);
    expect(ids).toEqual([
      'sales_b2b_discovery',
      'quote_contract_close',
      'product_demo',
      'project_progress',
      'hiring_interview',
      'cs_renewal',
      'weekly_standup',
      'supplier_negotiation',
    ]);
    for (const tpl of SME_QUICK_TEMPLATES) {
      expect(MEETING_SUMMARY_TEMPLATES).toContain(tpl.builtInTemplate);
      expect(tpl.sectionCuesVi.length).toBeGreaterThanOrEqual(4);
      expect(tpl.sectionCuesEn.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('recommends templates deterministically from title, customer, and project context (NFC & NFD)', () => {
    expect(
      recommendSmeQuickTemplate({ title: 'Báo giá & chốt hợp đồng quý 1'.normalize('NFD') }).templateId,
    ).toBe('quote_contract_close');
    expect(recommendSmeQuickTemplate({ title: 'Demo sản phẩm cho đối tác' }).templateId).toBe(
      'product_demo',
    );
    expect(recommendSmeQuickTemplate({ title: 'Phỏng vấn ứng viên kế toán' }).templateId).toBe(
      'hiring_interview',
    );
    expect(recommendSmeQuickTemplate({ title: 'CSKH & gia hạn gói năm 2027' }).templateId).toBe(
      'cs_renewal',
    );
    expect(
      recommendSmeQuickTemplate({ title: 'Đàm phán giá nhập với nhà cung cấp A' }).templateId,
    ).toBe('supplier_negotiation');
    expect(
      recommendSmeQuickTemplate({ title: 'Họp nhanh', customerName: 'Công ty Minh An' }).templateId,
    ).toBe('sales_b2b_discovery');
    expect(
      recommendSmeQuickTemplate({ title: 'Họp nhanh', projectName: 'Dự án kho Bình Dương' }).templateId,
    ).toBe('project_progress');
    expect(recommendSmeQuickTemplate({ title: '' }).templateId).toBe('weekly_standup');
  });

  it('builds structured note scaffold non-destructively, prevents duplicates, and honors NOTES_BODY_MAX', () => {
    const first = buildSmeTemplateNoteScaffold({
      existingDraft: 'Khách cần triển khai cho 25 nhân sự.',
      templateId: 'sales_b2b_discovery',
      locale: 'vi',
    });
    expect(first.inserted).toBe(true);
    expect(first.alreadyPresent).toBe(false);
    expect(first.draft).toContain('Khách cần triển khai cho 25 nhân sự.');
    expect(first.draft).toContain('[Khung ghi chú: Khảo sát B2B]');
    expect(first.draft).toContain('- Nhu cầu & nỗi đau hiện tại:');
    expect(countCodePoints(first.draft)).toBeLessThanOrEqual(NOTES_BODY_MAX);

    // Idempotent repeat tap
    const repeat = buildSmeTemplateNoteScaffold({
      existingDraft: first.draft,
      templateId: 'sales_b2b_discovery',
      locale: 'vi',
    });
    expect(repeat.inserted).toBe(false);
    expect(repeat.alreadyPresent).toBe(true);
    expect(repeat.draft).toBe(first.draft);

    // Near NOTES_BODY_MAX with astral emoji: never splits surrogate pairs or exceeds cap
    const nearLimit = '🚀'.repeat(NOTES_BODY_MAX - 10);
    const limited = buildSmeTemplateNoteScaffold({
      existingDraft: nearLimit,
      templateId: 'weekly_standup',
      locale: 'vi',
    });
    expect(limited.limitReached).toBe(true);
    expect(limited.inserted).toBe(false);
    expect(hasLoneSurrogate(limited.draft)).toBe(false);
    expect(countCodePoints(limited.draft)).toBeLessThanOrEqual(NOTES_BODY_MAX);
  });

  it('folds Vietnamese diacritics and đ/Đ purely without ES2018 escapes', () => {
    expect(foldVietnameseAscii('Đàm phán hợp đồng quý 4'.normalize('NFD'))).toBe(
      'dam phan hop dong quy 4',
    );
  });
});

describe('Linear-time PII / UUID / Token Scrubber & 60s Weekly Executive Summary (#13009)', () => {
  it('scrubs emails, phones, UUIDs, tokens, URLs, CCCD/MST/STK while keeping VND amounts and dates', () => {
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'abcdefghijklmno'].join(
      '.',
    );
    const fakeApiKey = ['sk', 'demo', '1234567890abcdef'].join('_');
    const fakeIntlPhone = ['+84', '988', '111', '222'].join(' ');
    const fakeMobile = ['091', '234', '5678'].join('');
    const dirty = [
      `Liên hệ anh Minh ${fakeMobile} hoặc ${fakeIntlPhone} (minh@acme.example.com) về hợp đồng 499.000 đ/tháng.`,
      'Mã cuộc họp 123e4567-e89b-12d3-a456-426614174000, link https://app.ludy.vn/api/meetings/secret',
      `Token Bearer ${fakeJwt} và ${fakeApiKey}`,
      'CCCD: 079091001234, MST 0312345678, ngày ký 25/12/2026 \u2014 chốt 50 triệu.',
    ].join('\n');

    const clean = scrubExecutiveShareText(dirty);
    expect(clean).not.toContain(fakeMobile);
    expect(clean).not.toContain(fakeIntlPhone);
    expect(clean).not.toContain('minh@acme.example.com');
    expect(clean).not.toContain('123e4567-e89b-12d3-a456-426614174000');
    expect(clean).not.toContain('https://app.ludy.vn');
    expect(clean).not.toContain('/api/meetings');
    expect(clean).not.toContain(fakeJwt);
    expect(clean).not.toContain(fakeApiKey);
    expect(clean).not.toContain('079091001234');
    expect(clean).not.toContain('0312345678');
    expect(clean).not.toContain('\u2014');
    // Preserves VND amounts and date
    expect(clean).toContain('499.000 đ');
    expect(clean).toContain('25/12/2026');
    expect(clean).toContain('50 triệu');

    expect(scrubExecutiveShareLine('A\ud800B test@corp.example.com \u2014 C', 50)).toBe('AB - C');
  });

  it('calculates exact 60-second SME Weekly Summary KPIs from DigestFacts', () => {
    const fakeTitlePhone = ['090', '911', '1222'].join('');
    const facts = {
      days: 7,
      cut: false,
      empty: false,
      meetings: [
        {
          meetingId: MEETING_1,
          title: `Chốt hợp đồng với khách ${fakeTitlePhone}`,
          startedAt: '2026-12-23T08:00:00.000Z',
          decisions: ['Chốt gói 499.000 đ/tháng cho năm 2027'],
          items: [
            {
              id: '00000000-0000-4000-8000-000000000401',
              title: 'Gửi hợp đồng cho sales@acme.example.com',
              who: 'Lan',
              whoUserId: USER_A,
              assigneeSeat: 'Kinh doanh',
              when: 'Hôm qua',
              whenDate: '2026-12-20',
              due: '2026-12-20T10:00:00.000Z',
              assigned: true,
              taskStatus: 'todo',
            },
            {
              id: '00000000-0000-4000-8000-000000000402',
              title: 'Xác nhận lịch triển khai',
              who: '',
              whoUserId: null,
              assigneeSeat: null,
              when: 'Tuần sau',
              whenDate: '2026-12-28',
              due: null,
              assigned: false,
              taskStatus: null,
            },
          ],
        },
        {
          meetingId: MEETING_2,
          title: 'Giao ban sản phẩm',
          startedAt: '2026-12-24T02:00:00.000Z',
          decisions: [],
          items: [],
        },
      ],
    } as unknown as DigestFacts;

    const nowMs = Date.parse('2026-12-25T05:00:00.000Z');
    const summary = computeWeeklyExecutiveSummary({ facts, locale: 'vi', nowMs });
    expect(summary).not.toBeNull();
    expect(summary!.meetingsCount).toBe(2);
    expect(summary!.publishedDecisionsCount).toBe(1);
    expect(summary!.openItemsCount).toBe(2);
    expect(summary!.overdueItemsCount).toBe(1);
    expect(summary!.unassignedItemsCount).toBe(1);
    expect(summary!.assignedItemsCount).toBe(1);
    expect(summary!.topMeeting?.meetingId).toBe(MEETING_1);
    expect(summary!.topMeeting?.title).not.toContain(fakeTitlePhone);
    expect(summary!.shareText).not.toContain('sales@acme.example.com');
    expect(summary!.shareText).not.toContain(fakeTitlePhone);
    expect(summary!.shareText).toContain('499.000 đ');

    expect(
      computeWeeklyExecutiveSummary({
        facts: { ...facts, empty: true, meetings: [] } as unknown as DigestFacts,
        locale: 'vi',
        nowMs,
      }),
    ).toBeNull();
  });
});

describe('Deterministic 0-100 Call Quality Scorecard (#13009)', () => {
  const sampleSegments: MeetingTranscriptSegment[] = [
    {
      id: '00000000-0000-4000-8000-000000000601',
      speakerLabel: 'Minh (Sales)',
      text: 'Nhu cầu hiện tại của bên anh là giảm thời gian lập biên bản sau họp.',
      startSeconds: 15,
      endSeconds: 22,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: '00000000-0000-4000-8000-000000000602',
      speakerLabel: 'Anh Hùng (Khách)',
      text: 'Ngân sách dự kiến khoảng 50 triệu/năm, anh sẽ trình giám đốc phê duyệt tuần sau.',
      startSeconds: 75,
      endSeconds: 88,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: '00000000-0000-4000-8000-000000000603',
      speakerLabel: 'Minh (Sales)',
      text: `Bước tiếp theo em gửi báo giá qua hung@khachhang.example.com hoặc ${['090', '123', '4567'].join('')} trước thứ 6.`,
      startSeconds: 135,
      endSeconds: 145,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
  ];

  it('auto-selects rubric from CRM links and meeting title', () => {
    expect(
      selectDefaultScorecardRubric({
        meetingTitle: 'Trao đổi triển khai',
        links: [{ kind: 'deal', name: 'Gói SME Q1' }],
      }).rubricId,
    ).toBe('sales_bant_vn');
    expect(
      selectDefaultScorecardRubric({
        meetingTitle: 'CSKH định kỳ & gia hạn năm 2027',
        links: [{ kind: 'party', name: 'Công ty An Khang' }],
      }).rubricId,
    ).toBe('cs_renewal');
    expect(
      selectDefaultScorecardRubric({
        meetingTitle: 'Giao ban kỹ thuật thứ 2',
        links: [],
      }).rubricId,
    ).toBe('general');
  });

  it('computes 0-100 score, [mm:ss] citations, manual overrides, and scrubbed coaching share text', () => {
    const scorecard = computeCallScorecard({
      rubricId: 'sales_bant_vn',
      transcriptSegments: sampleSegments,
      results: null,
      links: [{ kind: 'deal', name: 'Deal SME' }],
      locale: 'vi',
    });
    expect(scorecard.score).toBe(100);
    expect(scorecard.grade).toBe('A');
    expect(scorecard.criteria).toHaveLength(5);
    expect(scorecard.criteria[0]?.clockLabel).toBe('[00:15]');
    expect(scorecard.criteria[0]?.jumpSeconds).toBe(15);
    expect(scorecard.criteria[1]?.clockLabel).toBe('[01:15]');
    expect(scorecard.criteria[4]?.evidenceSnippet).not.toContain('hung@khachhang.example.com');
    expect(scorecard.criteria[4]?.evidenceSnippet).not.toContain(['090', '123', '4567'].join(''));

    // Manual override downgrades budget_pricing (20 pts) -> 80/100 Grade B
    const overridden = computeCallScorecard({
      rubricId: 'sales_bant_vn',
      transcriptSegments: sampleSegments,
      results: null,
      overrides: { budget_pricing: 'needs_work' },
      locale: 'vi',
    });
    expect(overridden.score).toBe(80);
    expect(overridden.grade).toBe('B');
    expect(overridden.hasAnyOverrides).toBe(true);

    const shareText = formatCallScorecardShareText({
      meetingTitle: `Khảo sát bán hàng với ${['090', '123', '4567'].join('')}`,
      scorecard: overridden,
      coachingNote: 'Cần xác nhận chiết khấu với sep@acme.example.com, mã 123e4567-e89b-12d3-a456-426614174000',
      locale: 'vi',
    });
    expect(shareText).toContain('80/100');
    expect(shareText).toContain('[00:15]');
    expect(shareText).not.toContain(['090', '123', '4567'].join(''));
    expect(shareText).not.toContain('sep@acme.example.com');
    expect(shareText).not.toContain('123e4567-e89b-12d3-a456-426614174000');
    expect(shareText).not.toContain('\u2014');
  });

  it('prevents substring false positives on ordinary Vietnamese & English speech (rồi, quý khách, chăm sóc, when/then)', () => {
    const ordinarySegments: MeetingTranscriptSegment[] = [
      {
        id: '00000000-0000-4000-8000-000000000611',
        speakerLabel: 'Nhân viên',
        text: 'Chào quý khách, bên em làm theo quy trình chăm sóc xong rồi, when ready then let us know.',
        startSeconds: 5,
        endSeconds: 12,
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ];

    const salesCard = computeCallScorecard({
      rubricId: 'sales_bant_vn',
      transcriptSegments: ordinarySegments,
      results: null,
      locale: 'vi',
    });
    expect(salesCard.criteria.find((c) => c.id === 'timeline_urgency')?.autoStatus).toBe(
      'needs_work',
    );

    const csCard = computeCallScorecard({
      rubricId: 'cs_renewal',
      transcriptSegments: ordinarySegments,
      results: null,
      locale: 'vi',
    });
    expect(csCard.criteria.find((c) => c.id === 'issue_risk')?.autoStatus).toBe('needs_work');
    expect(csCard.criteria.find((c) => c.id === 'value_roi')?.autoStatus).toBe('needs_work');
    expect(csCard.criteria.find((c) => c.id === 'followup_owner')?.autoStatus).toBe('needs_work');

    // Genuine whole-word matches still pass cleanly
    expect(containsWholePhrase('we achieved strong roi this year', 'roi')).toBe(true);
    expect(containsWholePhrase('đã xong rồi anh nhé', 'roi')).toBe(false);
    expect(containsWholePhrase('when ready then call', 'hen')).toBe(false);
  });

  it('keeps buildScorecardTranscriptSignature invariant across speaker renames & stage changes, but changes on redaction', () => {
    const draftSig = buildScorecardTranscriptSignature({
      segments: sampleSegments.map((s) => ({ ...s, stage: 'draft' as const, speakerLabel: 'Speaker 1' })),
    });
    const renamedPublishedSig = buildScorecardTranscriptSignature({
      segments: sampleSegments.map((s) => ({ ...s, stage: 'published' as const, speakerLabel: 'Anh Minh' })),
    });
    const redactedSig = buildScorecardTranscriptSignature({
      segments: sampleSegments.map((s, idx) =>
        idx === 0 ? { ...s, text: '[đã ẩn]' } : s,
      ),
    });

    expect(draftSig).toBe(renamedPublishedSig);
    expect(redactedSig).not.toBe(draftSig);
    expect(buildScorecardTranscriptSignature(null)).toBe('none');

    // Hashing covers all segments including redactions past index 2000
    const longSegments: MeetingTranscriptSegment[] = Array.from({ length: 2050 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      speakerLabel: 'Speaker',
      text: `Đoạn ${idx}`,
      startSeconds: idx,
      endSeconds: idx + 1,
      stage: 'published' as const,
      corrected: false,
      source: 'ludy' as const,
    }));
    const sigFull = buildScorecardTranscriptSignature({ segments: longSegments });
    const sigLateRedacted = buildScorecardTranscriptSignature({
      segments: longSegments.map((s, idx) => (idx === 2040 ? { ...s, text: '[đã ẩn]' } : s)),
    });
    expect(sigLateRedacted).not.toBe(sigFull);
  });

  it('subscribes cleanly to real QueryClient MeetingLinksSnapshot without observerOptionsUpdated loops', () => {
    const qc = new QueryClient();
    const scope = { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_A, meetingId: MEETING_1 };
    const linksKey = ['meetings', 'links', SERVER_A, ORG_A, USER_A, MEETING_1] as const;

    let notifications = 0;
    const unsub = subscribeScorecardLinksCache(qc, scope, () => {
      notifications += 1;
    });
    expect(typeof unsub).toBe('function');

    // Mount a real QueryObserver and call setOptions repeatedly (simulating un-memoized child re-renders)
    const observer = new QueryObserver(qc, {
      queryKey: linksKey,
      queryFn: async () => ({ links: [], crmUnavailable: false, projectsUnavailable: false }),
      enabled: false,
    });
    const unsubObs = observer.subscribe(() => undefined);
    observer.setOptions({
      queryKey: linksKey,
      queryFn: async () => ({ links: [], crmUnavailable: false, projectsUnavailable: false }),
      enabled: false,
    });
    observer.setOptions({
      queryKey: linksKey,
      queryFn: async () => ({ links: [], crmUnavailable: false, projectsUnavailable: false }),
      enabled: false,
    });
    expect(notifications).toBe(0);

    // Setting a MeetingLinksSnapshot ({ links: [...] }) notifies once & selects sales_bant_vn
    qc.setQueryData(linksKey, {
      links: [{ kind: 'deal', id: '00000000-0000-4000-8000-000000000999', name: 'Gói SME Q1' }],
      crmUnavailable: false,
      projectsUnavailable: false,
    });
    expect(notifications).toBe(1);
    const liveLinks = readScorecardLinksFromQueryClient(qc, scope, [{ kind: 'project', name: 'Old' }]);
    expect(liveLinks).toHaveLength(1);
    expect(
      selectDefaultScorecardRubric({ meetingTitle: 'Trao đổi', links: liveLinks }).rubricId,
    ).toBe('sales_bant_vn');

    // Clearing links to empty array notifies once and does NOT fall back to stale initial links
    qc.setQueryData(linksKey, {
      links: [],
      crmUnavailable: false,
      projectsUnavailable: false,
    });
    expect(notifications).toBe(2);
    const clearedLinks = readScorecardLinksFromQueryClient(qc, scope, [{ kind: 'deal', name: 'Stale' }]);
    expect(clearedLinks).toEqual([]);
    expect(
      selectDefaultScorecardRubric({ meetingTitle: 'Trao đổi', links: clearedLinks }).rubricId,
    ).toBe('general');

    unsubObs();
    unsub?.();
    qc.clear();
  });
});

// ---------------------------------------------------------------------------
// 3. Tenant-Scoped Offline Cache Isolation, Redaction Invalidation & Session Wipe
// ---------------------------------------------------------------------------

describe('Tenant-scoped scorecardOfflineCache (#13009)', () => {
  const baseNow = 1_760_000_000_000;

  it('isolates data by normalized (serverUrl, orgSlug, userId) and caps chunks <= 1600 UTF-8 bytes', async () => {
    const { kv, raw } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);

    await cache.saveMeetingScorecard({
      serverUrl: `${SERVER_A}/`,
      orgSlug: 'ORG-ALPHA',
      userId: USER_A.toUpperCase(),
      meetingId: MEETING_1,
      transcriptSignature: 'sig-v1',
      rubricId: 'sales_bant_vn',
      overrides: { need_pain: 'pass', budget_pricing: 'needs_work' },
      coachingNote: 'Khách cần chốt trước thứ 6. '.repeat(40),
      savedAt: baseNow,
    });

    // Normalized scope matches
    const loaded = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-v1',
      now: baseNow + 1000,
    });
    expect(loaded).not.toBeNull();
    expect(loaded!.overrides.budget_pricing).toBe('needs_work');
    expect(countCodePoints(loaded!.coachingNote)).toBeLessThanOrEqual(SCORECARD_CACHE_MAX_NOTE_LEN);

    // Every stored chunk strictly <= 1600 UTF-8 bytes
    const encoder = new TextEncoder();
    for (const [key, val] of raw.entries()) {
      if (key.startsWith('ludy.meetings.scorecard.v1.')) {
        expect(encoder.encode(val).length).toBeLessThanOrEqual(SCORECARD_CACHE_MAX_CHUNK_BYTES);
      }
    }

    // Cross-org, cross-user, and cross-server reads return null
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_B,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-v1',
        now: baseNow + 1000,
      }),
    ).toBeNull();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_B,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-v1',
        now: baseNow + 1000,
      }),
    ).toBeNull();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_B,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-v1',
        now: baseNow + 1000,
      }),
    ).toBeNull();
  });

  it('invalidates and evicts cached overrides & coaching note when transcriptSignature changes after redaction', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);

    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-before-redaction',
      rubricId: 'cs_renewal',
      overrides: { issue_risk: 'pass' },
      coachingNote: 'Ghi chú trước khi ẩn nội dung',
      savedAt: baseNow,
    });

    // Unloaded transcript ('none') online returns null WITHOUT evicting persisted entry
    const whileLoading = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'none',
      now: baseNow + 2000,
    });
    expect(whileLoading).toBeNull();

    // Offline read with allowUnloadedTranscript returns saved entry without eviction
    const offlineLoaded = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'none',
      allowUnloadedTranscript: true,
      now: baseNow + 3000,
    });
    expect(offlineLoaded?.coachingNote).toBe('Ghi chú trước khi ẩn nội dung');

    // After transcript redaction -> signature changes -> returns null AND evicts stale entry
    const afterRedaction = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-after-redaction',
      now: baseNow + 5000,
    });
    expect(afterRedaction).toBeNull();

    // Even querying old signature again finds it evicted
    const retryOld = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-before-redaction',
      now: baseNow + 6000,
    });
    expect(retryOld).toBeNull();
  });

  it('evictMeeting clears both the meeting scorecard entry and cached weeklySummary (even without a scorecard entry)', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);

    await cache.saveWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      savedAt: baseNow,
      summary: {
        days: 7,
        isPartial: false,
        meetingsCount: 1,
        publishedDecisionsCount: 1,
        openItemsCount: 1,
        overdueItemsCount: 0,
        unassignedItemsCount: 0,
        assignedItemsCount: 1,
        topMeeting: {
          meetingId: MEETING_2,
          title: 'Cuộc họp sắp bị xóa',
          dateIso: '2026-12-24T08:00:00.000Z',
          decisionCount: 1,
          openItemCount: 1,
          overdueItemCount: 0,
        },
        highlightLines: ['Chốt điều khoản riêng'],
        shareText: 'Tóm tắt 60 giây',
        generatedAtMs: baseNow,
      },
    });
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-keep',
      rubricId: 'general',
      overrides: { agenda_objective: 'pass' },
      coachingNote: 'Giữ lại cuộc họp 1',
      savedAt: baseNow,
    });

    // Evicting MEETING_2 (which has NO scorecard entry) must STILL wipe weeklySummary
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      now: baseNow + 500,
    });
    expect(
      await cache.loadWeeklySummary(SERVER_A, ORG_A, USER_A, { now: baseNow + 1000 }),
    ).toBeNull();
    // Unrelated meeting 1 scorecard remains intact
    expect(
      (
        await cache.loadMeetingScorecard({
          serverUrl: SERVER_A,
          orgSlug: ORG_A,
          userId: USER_A,
          meetingId: MEETING_1,
          transcriptSignature: 'sig-keep',
          now: baseNow + 1000,
        })
      )?.coachingNote,
    ).toBe('Giữ lại cuộc họp 1');

    // clearWeeklySummary clears weekly summary without removing meeting scorecards
    await cache.saveWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      savedAt: baseNow + 2000,
      summary: {
        days: 7,
        isPartial: false,
        meetingsCount: 1,
        publishedDecisionsCount: 0,
        openItemsCount: 0,
        overdueItemsCount: 0,
        unassignedItemsCount: 0,
        assignedItemsCount: 0,
        topMeeting: null,
        highlightLines: [],
        shareText: 'Tóm tắt',
        generatedAtMs: baseNow + 2000,
      },
    });
    await cache.clearWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      now: baseNow + 2500,
    });
    expect(
      await cache.loadWeeklySummary(SERVER_A, ORG_A, USER_A, { now: baseNow + 3000 }),
    ).toBeNull();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-keep',
        now: baseNow + 3000,
      }),
    ).not.toBeNull();
  });

  it('enforces 7-day TTL, 5-min future clock-skew guard, max 50 meetings LRU, and sanitized weekly snapshot', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);

    const savedWeekly = await cache.saveWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      savedAt: baseNow,
      summary: {
        days: 7,
        isPartial: false,
        meetingsCount: 3,
        publishedDecisionsCount: 4,
        openItemsCount: 5,
        overdueItemsCount: 1,
        unassignedItemsCount: 2,
        assignedItemsCount: 3,
        topMeeting: {
          meetingId: MEETING_1,
          title: 'Họp với 0912345678',
          dateIso: '2026-12-24T08:00:00.000Z',
          decisionCount: 2,
          openItemCount: 3,
          overdueItemCount: 1,
        },
        highlightLines: ['Liên hệ ceo@acme.example.com để ký 50 triệu'],
        shareText: `Bản tóm tắt ${['091', '234', '5678'].join('')} ceo@acme.example.com 123e4567-e89b-12d3-a456-426614174000 50 triệu`,
        generatedAtMs: baseNow,
      },
    });
    expect(savedWeekly).not.toBeNull();
    expect(savedWeekly!.topMeeting?.title).not.toContain(['091', '234', '5678'].join(''));
    expect(savedWeekly!.shareText).not.toContain('ceo@acme.example.com');
    expect(savedWeekly!.shareText).not.toContain('123e4567-e89b-12d3-a456-426614174000');

    // Future clock skew (> 5 min ahead of now) -> rejected
    expect(
      await cache.loadWeeklySummary(SERVER_A, ORG_A, USER_A, {
        now: baseNow - SCORECARD_CACHE_MAX_FUTURE_SKEW_MS - 10_000,
      }),
    ).toBeNull();

    // Re-save and verify 7-day TTL expiry
    await cache.saveWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      savedAt: baseNow,
      summary: { ...savedWeekly!, generatedAtMs: baseNow },
    });
    expect(
      await cache.loadWeeklySummary(SERVER_A, ORG_A, USER_A, {
        now: baseNow + SCORECARD_CACHE_TTL_MS + 1,
      }),
    ).toBeNull();

    // Max 50 meetings LRU cap
    for (let i = 1; i <= SCORECARD_CACHE_MAX_MEETINGS + 5; i += 1) {
      const suffix = String(i).padStart(12, '0');
      await cache.saveMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: `00000000-0000-4000-8000-${suffix}`,
        transcriptSignature: `sig-${i}`,
        rubricId: 'general',
        overrides: { agenda_objective: 'pass' },
        coachingNote: `Note ${i}`,
        savedAt: baseNow + i * 1000,
      });
    }
    const snap = await cache.load(SERVER_A, ORG_A, USER_A, { now: baseNow + 100_000 });
    expect(snap).not.toBeNull();
    expect(Object.keys(snap!.meetings).length).toBeLessThanOrEqual(SCORECARD_CACHE_MAX_MEETINGS);
  });

  it('fences stale writes by clearEpoch and wipes immediately on sign-out or org/user switch', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const fakeSession = makeFakeSession();
    const unsub = bindScorecardCacheSessionWipe(fakeSession, cache);

    const epochBefore = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(epochBefore);

    // Write using stale expectedEpoch is fenced out
    const fenced = await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-1',
      rubricId: 'general',
      overrides: { agenda_objective: 'pass' },
      coachingNote: 'Stale write',
      savedAt: baseNow,
      expectedEpoch: epochBefore,
    });
    expect(fenced).toBeNull();

    // Fresh write succeeds, then org switch wipes immediately
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-1',
      rubricId: 'general',
      overrides: { agenda_objective: 'pass' },
      coachingNote: 'Live write',
      savedAt: baseNow,
    });

    fakeSession.set({
      state: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B },
      userId: USER_A,
    });
    await Promise.resolve();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-1',
        now: baseNow + 1000,
      }),
    ).toBeNull();

    // Sign-out wipes too
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_B,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-1',
      rubricId: 'general',
      overrides: { agenda_objective: 'pass' },
      coachingNote: 'Before sign-out',
      savedAt: baseNow,
    });
    fakeSession.set({ state: { status: 'signed-out', notice: null }, userId: null });
    await Promise.resolve();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_B,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'sig-1',
        now: baseNow + 1000,
      }),
    ).toBeNull();

    unsub();
  });
});

// ---------------------------------------------------------------------------
// 4. Component Rendering & Interaction Tests
// ---------------------------------------------------------------------------

type Cleanup = (() => void) | void;

const hookDriver = vi.hoisted(() => ({
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
  memoCursor: 0,
  effects: [] as Array<{ deps: readonly unknown[] | undefined; cleanup: Cleanup } | undefined>,
  effectCursor: 0,
  pendingEffects: [] as Array<{
    idx: number;
    effect: () => Cleanup;
    deps: readonly unknown[] | undefined;
  }>,
  dirty: false,
}));

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const uiStubs = vi.hoisted(() => {
  const mk =
    (): ((props: Record<string, unknown>) => ReactElement | null) =>
    (props: Record<string, unknown>) =>
      props as unknown as ReactElement;
  return {
    Pressable: mk(),
    ScrollView: mk(),
    Text: mk(),
    TextInput: mk(),
    View: mk(),
    Badge: mk(),
    Banner: mk(),
    Body: mk(),
    ChoiceChip: mk(),
    SecondaryButton: mk(),
    SectionHeading: mk(),
  };
});

const runtimeStub = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    epoch: 1,
    sessionState: {
      status: 'active',
      serverUrl: 'https://api.example.test',
      orgSlug: 'org-alpha',
    } as SessionState,
    boundUserId: '00000000-0000-4000-8000-000000000101' as string | null,
    listeners,
    emitSessionChange() {
      for (const listener of Array.from(listeners)) listener();
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        const next = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
        if (!Object.is(prev, next)) {
          hookDriver.states[idx] = next;
          hookDriver.dirty = true;
        }
      };
      return [hookDriver.states[idx] as S, setState] as const;
    }) as unknown as typeof actual.useState,
    useRef: (<T,>(initialValue?: T) => {
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useMemo: (<T,>(factory: () => T, deps: readonly unknown[] | undefined) => {
      const idx = hookDriver.memoCursor++;
      const existing = hookDriver.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookDriver.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    }) as typeof actual.useMemo,
    useEffect: ((effect: () => Cleanup, deps?: readonly unknown[]) => {
      const idx = hookDriver.effectCursor++;
      const existing = hookDriver.effects[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookDriver.pendingEffects.push({ idx, effect, deps });
      }
    }) as typeof actual.useEffect,
  };
});

const appStateStub = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    currentState: 'active' as string,
    listeners,
    emit(next: string) {
      this.currentState = next;
      for (const listener of Array.from(listeners)) {
        listener(next);
      }
    },
  };
});

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return appStateStub.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateStub.listeners.add(listener);
      return {
        remove: () => {
          appStateStub.listeners.delete(listener);
        },
      };
    },
  },
  Pressable: uiStubs.Pressable,
  ScrollView: uiStubs.ScrollView,
  Text: uiStubs.Text,
  TextInput: uiStubs.TextInput,
  View: uiStubs.View,
}));

vi.mock('../src/ui/parts.tsx', () => ({
  Badge: uiStubs.Badge,
  Banner: uiStubs.Banner,
  Body: uiStubs.Body,
  ChoiceChip: uiStubs.ChoiceChip,
  SecondaryButton: uiStubs.SecondaryButton,
  SectionHeading: uiStubs.SectionHeading,
}));

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8fafc',
    border: '#6b7280',
    text: '#111827',
    muted: '#4b5563',
    primary: '#1d4ed8',
    primaryText: '#ffffff',
    danger: '#b91c1c',
    dangerText: '#ffffff',
    warning: '#92400e',
    warningBg: '#fef3c7',
    success: '#166534',
    badgeBg: '#e0e7ff',
    badgeText: '#1e3a8a',
  }),
}));

vi.mock('../src/runtime.ts', () => ({
  meetingsCache: {
    epoch: () => runtimeStub.epoch,
  },
  session: {
    state: () => runtimeStub.sessionState,
    boundUserId: () => runtimeStub.boundUserId,
    subscribe: (listener: () => void) => {
      runtimeStub.listeners.add(listener);
      return () => {
        runtimeStub.listeners.delete(listener);
      };
    },
  },
}));

const { MobileSmeTemplatePickerCard } = await import(
  '../src/screens/meetings/MobileSmeTemplatePickerCard.tsx'
);
const { MobileCallScorecardCard } = await import(
  '../src/screens/meetings/MobileCallScorecardCard.tsx'
);

function resetHookDriver() {
  for (const record of hookDriver.effects) {
    if (record && typeof record.cleanup === 'function') record.cleanup();
  }
  hookDriver.states = [];
  hookDriver.refs = [];
  hookDriver.memos = [];
  hookDriver.effects = [];
  hookDriver.pendingEffects = [];
  hookDriver.dirty = false;
  runtimeStub.epoch = 1;
  runtimeStub.sessionState = { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A };
  runtimeStub.boundUserId = USER_A;
  runtimeStub.listeners.clear();
}

function renderWithDriver<P>(Component: (props: P) => ReactNode, props: P): ReactNode {
  let tree: ReactNode = null;
  let safety = 0;
  do {
    hookDriver.stateCursor = 0;
    hookDriver.refCursor = 0;
    hookDriver.memoCursor = 0;
    hookDriver.effectCursor = 0;
    hookDriver.pendingEffects = [];
    hookDriver.dirty = false;
    tree = Component(props);
    for (const item of hookDriver.pendingEffects.splice(0)) {
      const prev = hookDriver.effects[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      hookDriver.effects[item.idx] = { deps: item.deps, cleanup: item.effect() };
    }
    safety += 1;
  } while (hookDriver.dirty && safety < 15);
  return tree;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const found: Array<ReactElement<Record<string, unknown>>> = [];
  const walk = (cur: ReactNode) => {
    if (Array.isArray(cur)) {
      for (const child of cur) walk(child);
      return;
    }
    if (!isValidElement(cur)) return;
    const el = cur as ReactElement<Record<string, unknown>>;
    if (predicate(el)) found.push(el);
    walk(el.props.children as ReactNode);
  };
  walk(node);
  return found;
}

describe('MobileSmeTemplatePickerCard & MobileCallScorecardCard UI behavior (#13009)', () => {
  beforeEach(() => {
    resetHookDriver();
  });

  afterEach(() => {
    resetHookDriver();
  });

  it('renders 8 SME chips, recommendation pill, and invokes template selection + 1-tap scaffold insert', () => {
    const onSelectTemplate = vi.fn();
    const onInsertScaffold = vi.fn();
    const tree = renderWithDriver(MobileSmeTemplatePickerCard, {
      title: 'Báo giá hợp đồng năm 2027',
      projectName: null,
      customerName: 'Công ty Minh An',
      hasProject: false,
      hasCustomer: true,
      selectedTemplateId: null,
      activeBuiltInTemplate: 'general',
      noteDraftLength: 0,
      locale: 'vi',
      onSelectTemplate,
      onInsertScaffold,
    });

    const chips = findElements(
      tree,
      (el) =>
        typeof el.props.testID === 'string' &&
        el.props.testID.startsWith('sme-template-chip-'),
    );
    expect(chips).toHaveLength(8);
    // When selectedTemplateId is null, the recommended chip must NOT appear selected
    const recChip = chips.find(
      (el) => el.props.testID === 'sme-template-chip-quote_contract_close',
    );
    expect((recChip?.props.accessibilityState as { selected?: boolean })?.selected).toBe(false);

    const supplierChip = chips.find(
      (el) => el.props.testID === 'sme-template-chip-supplier_negotiation',
    );
    expect(supplierChip).toBeDefined();
    (supplierChip!.props.onPress as () => void)();
    expect(onSelectTemplate).toHaveBeenCalledWith('supplier_negotiation', 'supplier');

    const [insertBtn] = findElements(
      tree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Chèn khung ghi chú',
    );
    expect(insertBtn).toBeDefined();
    (insertBtn!.props.onPress as () => void)();
    expect(onInsertScaffold).toHaveBeenCalledWith('quote_contract_close' satisfies SmeQuickTemplateId);
  });

  it('hides MobileCallScorecardCard for viewer role and supports jump, offline overrides, note save, and scrubbed share', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };
    const onJumpToSecond = vi.fn();

    const viewerTree = renderWithDriver(MobileCallScorecardCard, {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát bán hàng',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'viewer',
      locale: 'vi',
      transcriptSegments: [],
      results: null,
      transcriptSignature: 'sig-1',
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
      onJumpToSecond,
    });
    expect(viewerTree).toBeNull();

    resetHookDriver();
    const props = {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát bán hàng B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [
        {
          id: '00000000-0000-4000-8000-000000000701',
          speakerLabel: 'Sales',
          text: `Nhu cầu khách là đồng bộ báo giá ${['090', '912', '3456'].join('')}`,
          startSeconds: 42,
          endSeconds: 50,
          stage: 'published' as const,
          corrected: false,
          source: 'ludy' as const,
        },
      ],
      results: null as MeetingResults | null,
      links: [{ kind: 'deal', name: 'Deal A' }],
      transcriptSignature: 'sig-live-1',
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
      onJumpToSecond,
    };

    let tree = renderWithDriver(MobileCallScorecardCard, props);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, props);

    // Click [00:42] jump citation
    const [jumpBtn] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-jump-need_pain',
    );
    expect(jumpBtn).toBeDefined();
    (jumpBtn!.props.onPress as () => void)();
    expect(onJumpToSecond).toHaveBeenCalledWith(42);

    // Toggle manual override for budget_pricing -> persists offline
    const [overridePassBtn] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-override-pass-budget_pricing',
    );
    expect(overridePassBtn).toBeDefined();
    (overridePassBtn!.props.onPress as () => void)();
    tree = renderWithDriver(MobileCallScorecardCard, props);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    const stored = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'sig-live-1',
    });
    expect(stored?.overrides.budget_pricing).toBe('pass');

    // Type private coaching note -> excluded from share text by default
    const [noteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (noteInput!.props.onChangeText as (v: string) => void)(
      'Ghi chú riêng nội bộ: liên hệ an@khach.example.com sau buổi demo',
    );
    tree = renderWithDriver(MobileCallScorecardCard, props);

    const [shareBtnDefault] = findElements(
      tree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Chia sẻ chấm điểm',
    );
    expect(shareBtnDefault).toBeDefined();
    (shareBtnDefault!.props.onPress as () => void)();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, props);
    expect(sharePort.copyText).toHaveBeenCalledTimes(1);
    const defaultSharedText = (sharePort.copyText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(defaultSharedText).not.toContain('Ghi chú riêng nội bộ');
    expect(defaultSharedText).not.toContain('an@khach.example.com');
    expect(defaultSharedText).not.toContain(['090', '912', '3456'].join(''));
    expect(defaultSharedText).toContain('[00:42]');

    // Opt in to include note when sharing -> includes scrubbed coaching note
    const [includeNoteToggle] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-include-note-toggle',
    );
    expect(includeNoteToggle).toBeDefined();
    (includeNoteToggle!.props.onPress as () => void)();
    tree = renderWithDriver(MobileCallScorecardCard, props);

    const [shareBtnWithNote] = findElements(
      tree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Chia sẻ chấm điểm',
    );
    (shareBtnWithNote!.props.onPress as () => void)();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, props);
    expect(sharePort.copyText).toHaveBeenCalledTimes(2);
    const optedInSharedText = (sharePort.copyText as ReturnType<typeof vi.fn>).mock.calls[1]?.[0] as string;
    expect(optedInSharedText).toContain('Ghi chú riêng nội bộ');
    expect(optedInSharedText).not.toContain('an@khach.example.com');
    expect(optedInSharedText).not.toContain(['090', '912', '3456'].join(''));
    expect(optedInSharedText).toContain('[00:42]');
  });

  it('disables editing/sharing while transcriptLoading or without transcript data, and reloads no-transcript saved notes', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };

    // Pre-save a note for a meeting with no transcript ('none')
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'none',
      rubricId: 'general',
      overrides: {},
      coachingNote: 'Ghi chú thủ công không cần bản chép lời',
      savedAt: Date.now(),
    });

    // While transcriptLoading=true, editing & sharing are disabled
    const loadingTree = renderWithDriver(MobileCallScorecardCard, {
      meetingId: MEETING_2,
      meetingTitle: 'Họp nhanh',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'owner',
      locale: 'vi',
      transcriptSegments: [],
      results: null,
      transcriptSignature: 'none',
      transcriptLoading: true,
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    });
    const [loadingShareBtn] = findElements(
      loadingTree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Chia sẻ chấm điểm',
    );
    expect(loadingShareBtn?.props.disabled).toBe(true);

    // Once settled (transcriptLoading=false) with no transcript: reloads saved note & keeps share disabled until scored
    resetHookDriver();
    const settledProps = {
      meetingId: MEETING_2,
      meetingTitle: 'Họp nhanh',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'owner' as const,
      locale: 'vi' as const,
      transcriptSegments: [] as MeetingTranscriptSegment[],
      results: null,
      transcriptSignature: 'none',
      transcriptLoading: false,
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    };
    let tree = renderWithDriver(MobileCallScorecardCard, settledProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, settledProps);

    const [noteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteInput?.props.value).toBe('Ghi chú thủ công không cần bản chép lời');

    const [shareBtn] = findElements(
      tree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Chia sẻ chấm điểm',
    );
    expect(shareBtn?.props.disabled).toBe(true);
  });

  it('persists overrides and flushes unsaved dirty coaching note when unmounted immediately', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };

    const props = {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [
        {
          id: '00000000-0000-4000-8000-000000000702',
          speakerLabel: 'Sales',
          text: 'Nhu cầu khách là đồng bộ hóa đơn tự động.',
          startSeconds: 18,
          endSeconds: 25,
          stage: 'published' as const,
          corrected: false,
          source: 'ludy' as const,
        },
      ],
      results: null,
      transcriptSignature: 'text:1:abc123',
      transcriptLoading: false,
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    };

    let tree = renderWithDriver(MobileCallScorecardCard, props);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, props);
    const [noteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    // Type without blurring and immediately unmount (navigating back)
    (noteInput!.props.onChangeText as (v: string) => void)('Ghi chú cần tự lưu khi thoát màn hình');
    tree = renderWithDriver(MobileCallScorecardCard, props);
    expect(tree).not.toBeNull();

    // Unmount runs cleanup effects -> flushes dirty note without dropping the async write
    resetHookDriver();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();

    const stored = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:abc123',
    });
    expect(stored?.coachingNote).toBe('Ghi chú cần tự lưu khi thoát màn hình');

    // Preserves dirty offline note when transcript first arrives ('none' -> realSig)
    resetHookDriver();
    const offlineProps = {
      ...props,
      meetingId: MEETING_2,
      transcriptSegments: [] as MeetingTranscriptSegment[],
      transcriptSignature: 'none',
      transcriptLoading: false,
      isReadOnly: true,
    };
    let offlineTree = renderWithDriver(MobileCallScorecardCard, offlineProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    offlineTree = renderWithDriver(MobileCallScorecardCard, offlineProps);
    const [offlineNoteInput] = findElements(
      offlineTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (offlineNoteInput!.props.onChangeText as (v: string) => void)('Ghi chú viết lúc ngoại tuyến');
    offlineTree = renderWithDriver(MobileCallScorecardCard, offlineProps);

    // Reconnect: loading starts, then settled transcript arrives with real signature
    offlineTree = renderWithDriver(MobileCallScorecardCard, {
      ...offlineProps,
      isReadOnly: false,
      transcriptLoading: true,
    });
    offlineTree = renderWithDriver(MobileCallScorecardCard, {
      ...offlineProps,
      isReadOnly: false,
      transcriptLoading: false,
      transcriptSegments: props.transcriptSegments,
      transcriptSignature: 'text:1:arrived',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();

    const [noteAfterArrival] = findElements(
      offlineTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterArrival?.props.value).toBe('Ghi chú viết lúc ngoại tuyến');
    const savedAfterArrival = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'text:1:arrived',
    });
    expect(savedAfterArrival?.coachingNote).toBe('Ghi chú viết lúc ngoại tuyến');

    // Unmount flush after evictMeeting is fenced out and NEVER resurrects deleted meeting
    resetHookDriver();
    let evictTree = renderWithDriver(MobileCallScorecardCard, props);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    evictTree = renderWithDriver(MobileCallScorecardCard, props);
    const [evictInput] = findElements(
      evictTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (evictInput!.props.onChangeText as (v: string) => void)('Không được hồi sinh sau khi xóa');
    evictTree = renderWithDriver(MobileCallScorecardCard, props);
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
    });
    // Now unmount without re-rendering
    resetHookDriver();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'text:1:abc123',
      }),
    ).toBeNull();
  });

  it('invalidates pre-redaction S1 data loaded offline when redacted S2 arrives (both non-dirty and dirty) and blocks pre-hydration overwrites', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };

    const baseProps = {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [] as MeetingTranscriptSegment[],
      results: null,
      transcriptSignature: 'none',
      transcriptLoading: false,
      isReadOnly: true,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    };

    const redactedSegments: MeetingTranscriptSegment[] = [
      {
        id: '00000000-0000-4000-8000-000000000709',
        speakerLabel: 'Sales',
        text: 'Bản chép lời sau khi ẩn thông tin.',
        startSeconds: 10,
        endSeconds: 15,
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ];

    // Seed pre-redaction S1 entry on device
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:sig-s1',
      rubricId: 'sales_bant_vn',
      overrides: { budget_pricing: 'pass' },
      coachingNote: 'Ghi chú trước khi ẩn dữ liệu S1',
      savedAt: Date.now(),
    });

    // 1. Editing before cache load settles MUST be ignored and never overwrite stored data
    resetHookDriver();
    let tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    const [preHydrateBtn] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-override-needs-work-need_pain',
    );
    expect(preHydrateBtn?.props.disabled).toBe(true);
    (preHydrateBtn!.props.onPress as () => void)();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    const [hydratedNoteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(hydratedNoteInput?.props.value).toBe('Ghi chú trước khi ẩn dữ liệu S1');
    const [hydratedBudgetPass] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-override-pass-budget_pricing',
    );
    expect((hydratedBudgetPass?.props.accessibilityState as { selected?: boolean })?.selected).toBe(
      true,
    );

    // 2. Non-dirty case: reconnect -> redacted S2 arrives -> UI resets & S1 evicted, never re-saved under S2
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...baseProps,
      isReadOnly: false,
      transcriptLoading: true,
    });
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...baseProps,
      isReadOnly: false,
      transcriptLoading: false,
      transcriptSegments: redactedSegments,
      transcriptSignature: 'text:1:sig-s2',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...baseProps,
      isReadOnly: false,
      transcriptLoading: false,
      transcriptSegments: redactedSegments,
      transcriptSignature: 'text:1:sig-s2',
    });
    const [noteAfterNonDirtyRedaction] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterNonDirtyRedaction?.props.value).toBe('');
    const [budgetPassAfterRedaction] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-override-pass-budget_pricing',
    );
    expect(
      (budgetPassAfterRedaction?.props.accessibilityState as { selected?: boolean })?.selected,
    ).toBe(false);
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'text:1:sig-s2',
      }),
    ).toBeNull();

    // 3. Dirty case: S1 loaded offline -> user edits note offline -> redacted S2 arrives ->
    // pre-redaction edit is discarded, NOT saved under S2, and S1 is evicted
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'text:1:sig-s1',
      rubricId: 'sales_bant_vn',
      overrides: { need_pain: 'pass' },
      coachingNote: 'Bản S1 cũ',
      savedAt: Date.now(),
    });
    const dirtyBaseProps = { ...baseProps, meetingId: MEETING_2 };
    resetHookDriver();
    let dirtyTree = renderWithDriver(MobileCallScorecardCard, dirtyBaseProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    dirtyTree = renderWithDriver(MobileCallScorecardCard, dirtyBaseProps);
    const [dirtyInput] = findElements(
      dirtyTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(dirtyInput?.props.value).toBe('Bản S1 cũ');
    (dirtyInput!.props.onChangeText as (v: string) => void)('Sửa offline trên bản S1 trước khi ẩn');
    dirtyTree = renderWithDriver(MobileCallScorecardCard, dirtyBaseProps);

    // Reconnect and receive redacted S2
    dirtyTree = renderWithDriver(MobileCallScorecardCard, {
      ...dirtyBaseProps,
      isReadOnly: false,
      transcriptLoading: true,
    });
    dirtyTree = renderWithDriver(MobileCallScorecardCard, {
      ...dirtyBaseProps,
      isReadOnly: false,
      transcriptLoading: false,
      transcriptSegments: redactedSegments,
      transcriptSignature: 'text:1:sig-s2',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    dirtyTree = renderWithDriver(MobileCallScorecardCard, {
      ...dirtyBaseProps,
      isReadOnly: false,
      transcriptLoading: false,
      transcriptSegments: redactedSegments,
      transcriptSignature: 'text:1:sig-s2',
    });
    const [noteAfterDirtyRedaction] = findElements(
      dirtyTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterDirtyRedaction?.props.value).toBe('');
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_2,
        transcriptSignature: 'text:1:sig-s2',
      }),
    ).toBeNull();
  });

  it('completes overlapping concurrent evictMeeting calls without dropping earlier evictions', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const now = Date.now();
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:a',
      rubricId: 'sales_bant_vn',
      overrides: { need_pain: 'pass' },
      coachingNote: 'Note A',
      savedAt: now,
    });
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'text:1:b',
      rubricId: 'cs_renewal',
      overrides: { adoption_health: 'pass' },
      coachingNote: 'Note B',
      savedAt: now,
    });

    await Promise.all([
      cache.evictMeeting({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
      }),
      cache.evictMeeting({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_2,
      }),
    ]);

    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'text:1:a',
      }),
    ).toBeNull();
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_2,
        transcriptSignature: 'text:1:b',
      }),
    ).toBeNull();
  });

  it('preserves dirty note across failed reconnect (none -> loading -> none), restamps none->S1 so S2 evicts, scores past 1500 segments, and avoids substring template false positives', async () => {
    // 1. Substring false positive check: "Leadership sync" must NOT match 'lead' -> sales_b2b_discovery
    const leadershipRec = recommendSmeQuickTemplate({ title: 'Leadership sync' });
    expect(leadershipRec.templateId).not.toBe('sales_b2b_discovery');

    // 2. Empty transcript returns 'none' (not a real signature)
    expect(buildScorecardTranscriptSignature({ segments: [] })).toBe('none');

    // 3. Scoring scans past segment 1500 so late commitments/next steps are not missed
    const longSegments: MeetingTranscriptSegment[] = Array.from({ length: 1605 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      speakerLabel: idx % 2 === 0 ? 'Sales' : 'Khách',
      text:
        idx === 1602
          ? 'Chốt bước tiếp theo gửi hợp đồng trước thứ Sáu tuần này.'
          : 'Trao đổi chi tiết vận hành bình thường.',
      startSeconds: idx * 3,
      endSeconds: idx * 3 + 2,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    }));
    const longCard = computeCallScorecard({
      rubricId: 'sales_bant_vn',
      transcriptSegments: longSegments,
      results: null,
      locale: 'vi',
    });
    const nextStepsCriterion = longCard.criteria.find((c) => c.id === 'next_step_commitment');
    expect(nextStepsCriterion?.effectiveStatus).toBe('pass');
    expect(nextStepsCriterion?.jumpSeconds).toBe(1602 * 3);

    // 4. Entry saved under 'none' is restamped on first load under S1, so later S2 redaction evicts it
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'none',
      rubricId: 'sales_bant_vn',
      overrides: { need_pain: 'pass' },
      coachingNote: 'Ghi chú trước khi có bản chép lời',
      savedAt: Date.now(),
    });
    const firstLoaded = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:sig-s1',
    });
    expect(firstLoaded?.transcriptSignature).toBe('text:1:sig-s1');
    expect(firstLoaded?.coachingNote).toBe('Ghi chú trước khi có bản chép lời');
    const afterRedaction = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:sig-s2',
    });
    expect(afterRedaction).toBeNull();

    // 5. Dirty offline coaching note survives a failed reconnect ('none' -> loading -> 'none')
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };
    const offlineProps = {
      meetingId: MEETING_2,
      meetingTitle: 'Khảo sát B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [] as MeetingTranscriptSegment[],
      results: null,
      transcriptSignature: 'none',
      transcriptLoading: false,
      isReadOnly: true,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    };
    resetHookDriver();
    let tree = renderWithDriver(MobileCallScorecardCard, offlineProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, offlineProps);

    const [noteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (noteInput!.props.onChangeText as (v: string) => void)('Ghi chú chưa kịp đồng bộ khi mạng rớt');
    tree = renderWithDriver(MobileCallScorecardCard, offlineProps);

    // Reconnect attempt starts (loading=true), then fails (loading=false, still 'none')
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...offlineProps,
      isReadOnly: false,
      transcriptLoading: true,
    });
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...offlineProps,
      isReadOnly: true,
      transcriptLoading: false,
      transcriptSignature: 'none',
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, {
      ...offlineProps,
      isReadOnly: true,
      transcriptLoading: false,
      transcriptSignature: 'none',
    });
    const [noteAfterFailedReconnect] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterFailedReconnect?.props.value).toBe('Ghi chú chưa kịp đồng bộ khi mạng rớt');
  });

  it('keeps multi-line SME scaffold separate from live noteDraft, supports all 15 criterion overrides, survives unrelated concurrent eviction on load, surfaces null-save errors, and avoids rubric substring false positives', async () => {
    // 1. Multi-line scaffold stays structured in activeSmeScaffoldDraft; noteDraft stays clean
    // so 1-tap moment bookmarks and Stop flush never swallow or save blank template prompts.
    const scaffold = buildSmeTemplateNoteScaffold({
      existingDraft: '',
      templateId: 'sales_b2b_discovery',
      locale: 'vi',
      maxChars: NOTES_APPEND_TEXT_MAX,
    });
    const sections = parseSmeScaffoldSections(scaffold.draft);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.heading).toContain('Khảo sát B2B');
    expect(sections[0]?.cues.length).toBeGreaterThanOrEqual(4);

    // Start recording with scaffold isolated -> noteDraft is '' (not polluted with blank scaffold)
    const liveNoteDraftAtStart = '';
    const bookmark = appendPendingMomentNote([], {
      durationMs: 12_000,
      tag: 'decision',
      locale: 'vi',
      draftText: liveNoteDraftAtStart,
    });
    expect(bookmark.ok).toBe(true);
    if (bookmark.ok) {
      expect(bookmark.includedDraft).toBe(false);
      expect(bookmark.note.text).not.toContain('[Khung ghi chú');
    }
    const flushedOnStopWithoutEdit = flushDraftIntoPendingNotes([], liveNoteDraftAtStart, 25_000);
    expect(flushedOnStopWithoutEdit).toHaveLength(0);

    // Tapping a single cue prefills ONLY that cue into noteDraft
    const prefilled = prefillCueIntoNoteDraft('', sections[0]!.cues[0]!, NOTES_APPEND_TEXT_MAX);
    expect(prefilled).toContain('Nhu cầu');
    expect(prefilled).not.toContain('\n');

    // Static check that RecordMeetingScreen keeps activeSmeScaffoldDraft isolated from carriedDraft
    const recordScreenSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/RecordMeetingScreen.tsx'),
      'utf8',
    );
    expect(recordScreenSrc).toContain('setActiveSmeScaffoldDraft(preInsertedDraft)');
    expect(recordScreenSrc).toContain('testID="live-sme-scaffold-card"');
    expect(recordScreenSrc).toContain('setRehydratedFromOffline(carriedNotes.length > 0 || recoveredDraft.length > 0)');

    // 2. selectDefaultScorecardRubric uses whole-phrase matching: "Kiểm kê kho trống" must NOT match "ho tro"
    expect(selectDefaultScorecardRubric({ meetingTitle: 'Kiểm kê kho trống' }).rubricId).toBe('general');

    // 3. All 15 unique criterion IDs across the 3 rubrics round-trip cleanly through offline cache
    expect(SCORECARD_ALL_CRITERION_IDS.length).toBe(15);
    const allFifteenOverrides: Record<string, ScorecardManualOverride> = {};
    for (let i = 0; i < SCORECARD_ALL_CRITERION_IDS.length; i += 1) {
      allFifteenOverrides[SCORECARD_ALL_CRITERION_IDS[i]!] = i % 2 === 0 ? 'pass' : 'needs_work';
    }
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:fifteen',
      rubricId: 'sales_bant_vn',
      overrides: allFifteenOverrides,
      coachingNote: 'Đủ 15 tiêu chí',
      savedAt: Date.now(),
    });
    const loadedFifteen = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:fifteen',
    });
    expect(Object.keys(loadedFifteen?.overrides ?? {})).toHaveLength(15);
    for (const id of SCORECARD_ALL_CRITERION_IDS) {
      expect(loadedFifteen?.overrides[id]).toBe(allFifteenOverrides[id]);
    }

    // 4. Queued loadMeetingScorecard(MEETING_1) survives an overlapping unrelated evictMeeting(MEETING_2)
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'text:1:m2',
      rubricId: 'general',
      overrides: { purpose_agenda: 'pass' },
      coachingNote: 'Sẽ bị xóa',
      savedAt: Date.now(),
    });
    const [m1Loaded] = await Promise.all([
      cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_1,
        transcriptSignature: 'text:1:fifteen',
      }),
      cache.evictMeeting({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_2,
      }),
    ]);
    expect(m1Loaded?.coachingNote).toBe('Đủ 15 tiêu chí');

    // 5. Card surfaces an error banner and preserves dirty retry when saveMeetingScorecard resolves null
    // for non-empty content, while treating explicit clear (empty content -> null) as success.
    let failSaveNull = true;
    const fakeCache = {
      ...cache,
      saveMeetingScorecard: vi.fn(async (params: Parameters<typeof cache.saveMeetingScorecard>[0]) => {
        if (failSaveNull) return null;
        return cache.saveMeetingScorecard(params);
      }),
    };
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };
    const cardProps = {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [
        {
          id: '00000000-0000-4000-8000-000000000777',
          speakerLabel: 'Sales',
          text: 'Nhu cầu khách là đồng bộ đơn hàng.',
          startSeconds: 5,
          endSeconds: 10,
          stage: 'published' as const,
          corrected: false,
          source: 'ludy' as const,
        },
      ],
      results: null,
      transcriptSignature: 'text:1:fifteen',
      transcriptLoading: false,
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: fakeCache,
    };
    resetHookDriver();
    let cardTree = renderWithDriver(MobileCallScorecardCard, cardProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    cardTree = renderWithDriver(MobileCallScorecardCard, cardProps);

    const [noteInput] = findElements(
      cardTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (noteInput!.props.onChangeText as (v: string) => void)('Ghi chú cần báo lỗi nếu lưu null');
    cardTree = renderWithDriver(MobileCallScorecardCard, cardProps);

    const [saveBtn] = findElements(
      cardTree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Lưu ghi chú',
    );
    (saveBtn!.props.onPress as () => void)();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    cardTree = renderWithDriver(MobileCallScorecardCard, cardProps);

    const dangerBanners = findElements(
      cardTree,
      (el) => el.type === uiStubs.Banner && el.props.tone === 'danger',
    );
    expect(dangerBanners.length).toBeGreaterThanOrEqual(1);

    // Unmount retry flushes dirty note once storage recovers
    failSaveNull = false;
    resetHookDriver();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    const persistedAfterRetry = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:fifteen',
    });
    expect(persistedAfterRetry?.coachingNote).toBe('Ghi chú cần báo lỗi nếu lưu null');
  });

  it('flushes unsaved coaching note on AppState background before auto-lock, blocks overwrite on rejected cache load with retry, and restamps on draft word-replace', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createScorecardOfflineCache(kv);
    const sharePort: SharePort = {
      copyText: vi.fn(async () => true),
      shareText: vi.fn(async () => 'shared' as const),
    };

    const baseProps = {
      meetingId: MEETING_1,
      meetingTitle: 'Khảo sát B2B',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      role: 'member' as const,
      locale: 'vi' as const,
      transcriptSegments: [
        {
          id: '00000000-0000-4000-8000-000000000811',
          speakerLabel: 'Sales',
          text: 'Nhu cầu khách là đồng bộ hóa đơn.',
          startSeconds: 12,
          endSeconds: 18,
          stage: 'draft' as const,
          corrected: false,
          source: 'ludy' as const,
        },
      ],
      results: null,
      transcriptSignature: 'text:1:before-lock',
      transcriptLoading: false,
      isReadOnly: false,
      accessRevoked: false,
      sharePort,
      scorecardCache: cache,
    };

    // 1. Type -> background -> auto-lock -> unlock -> remount restores unsaved note
    resetHookDriver();
    appStateStub.currentState = 'active';
    let tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);

    const [noteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (noteInput!.props.onChangeText as (v: string) => void)('Ghi chú trước khi chuyển app và khóa máy');
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);

    // App moves to background while session is still active -> flushes dirty note
    appStateStub.emit('background');
    for (let i = 0; i < 15; i += 1) await Promise.resolve();

    // Auto-lock fires (>60s later): session transitions to 'locked' -> card clears RAM state
    const prevSession = runtimeStub.sessionState;
    runtimeStub.sessionState = { status: 'locked', serverUrl: SERVER_A };
    runtimeStub.emitSessionChange();
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    const [lockedNoteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(lockedNoteInput?.props.value).toBe('');

    // Unlock -> remount -> saved note is restored from encrypted cache
    runtimeStub.sessionState = prevSession;
    appStateStub.currentState = 'active';
    resetHookDriver();
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    tree = renderWithDriver(MobileCallScorecardCard, baseProps);
    const [restoredNoteInput] = findElements(
      tree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(restoredNoteInput?.props.value).toBe('Ghi chú trước khi chuyển app và khóa máy');

    // 2. Rejected cache load keeps editing disabled, renders error + retry, and never overwrites stored note
    let failFirstLoad = true;
    const flakyCache = {
      ...cache,
      loadMeetingScorecard: vi.fn(
        async (params: Parameters<typeof cache.loadMeetingScorecard>[0]) => {
          if (failFirstLoad) {
            failFirstLoad = false;
            throw new Error('secure-storage-transient-error');
          }
          return cache.loadMeetingScorecard(params);
        },
      ),
    };
    resetHookDriver();
    const flakyProps = { ...baseProps, scorecardCache: flakyCache };
    let flakyTree = renderWithDriver(MobileCallScorecardCard, flakyProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    flakyTree = renderWithDriver(MobileCallScorecardCard, flakyProps);

    const [loadErrBanner] = findElements(
      flakyTree,
      (el) => el.props.testID === 'scorecard-load-error-banner',
    );
    expect(loadErrBanner).toBeDefined();
    const [disabledOverrideBtn] = findElements(
      flakyTree,
      (el) => el.props.testID === 'scorecard-override-pass-need_pain',
    );
    expect(disabledOverrideBtn?.props.disabled).toBe(true);
    // Attempting to click while in load-error state must NOT overwrite the stored note
    (disabledOverrideBtn!.props.onPress as () => void)();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    // Tap Retry -> loads original stored note cleanly
    const [retryBtn] = findElements(
      flakyTree,
      (el) =>
        el.type === uiStubs.SecondaryButton &&
        el.props.label === 'Thử tải lại ghi chú ngoại tuyến',
    );
    expect(retryBtn).toBeDefined();
    (retryBtn!.props.onPress as () => void)();
    flakyTree = renderWithDriver(MobileCallScorecardCard, flakyProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    flakyTree = renderWithDriver(MobileCallScorecardCard, flakyProps);
    const [retriedNoteInput] = findElements(
      flakyTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(retriedNoteInput?.props.value).toBe('Ghi chú trước khi chuyển app và khóa máy');

    // 3. Draft word replace preserves & restamps overrides + private coaching note across ALL
    // real timing orders:
    // (a) S2 arrives FIRST while modal stays open, THEN revision bump lands
    // (b) Two consecutive replaces in the same open modal (S1 -> S2 -> S3)
    // (c) Empty scorecard -> word replace (S1 -> S2 before bump) -> write note -> redaction (S2 -> S3)
    //     MUST wipe UI and cache (stale pendingEditRestampRef must NEVER bypass redaction)
    // (d) Non-transcript redaction (title/results redacted, signature unchanged) via redactionRevision
    //     MUST unconditionally wipe UI state.
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:s1-typo',
      rubricId: 'sales_bant_vn',
      overrides: { budget_pricing: 'pass' },
      coachingNote: 'Ghi chú cần giữ nguyên qua 2 lần sửa chính tả',
      savedAt: Date.now(),
    });
    resetHookDriver();
    const typoProps = {
      ...baseProps,
      transcriptSignature: 'text:1:s1-typo',
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 0,
      redactionRevision: 0,
    };
    let typoTree = renderWithDriver(MobileCallScorecardCard, typoProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    typoTree = renderWithDriver(MobileCallScorecardCard, typoProps);

    // Open DraftWordReplaceModal -> snapshot S1
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
    });

    // Replace #1: evictMeeting + S2 arrives FIRST with modal still open, BEFORE revision bump
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
    });
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 0,
      transcriptSignature: 'text:1:s2-typo',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    // Revision bump #1 lands after S2 -> restores & restamps under S2, and re-arms snapshot for S2
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:s2-typo',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:s2-typo',
    });
    const [noteAfterFirstTypo] = findElements(
      typoTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterFirstTypo?.props.value).toBe('Ghi chú cần giữ nguyên qua 2 lần sửa chính tả');
    // Must NOT display a misleading "cleared" banner when note was preserved across word replace
    const bannersAfterTypo = findElements(typoTree, (el) => el.type === uiStubs.Banner);
    expect(JSON.stringify(bannersAfterTypo)).not.toContain('Đã xóa ghi chú riêng');

    // Replace #2 in the SAME open modal: evictMeeting + S3 arrives FIRST, THEN revision bump #2
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
    });
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:s3-typo',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 2,
      transcriptSignature: 'text:1:s3-typo',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 2,
      transcriptSignature: 'text:1:s3-typo',
    });
    const [noteAfterSecondTypo] = findElements(
      typoTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterSecondTypo?.props.value).toBe('Ghi chú cần giữ nguyên qua 2 lần sửa chính tả');
    const restampedS3 = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:s3-typo',
    });
    expect(restampedS3?.coachingNote).toBe('Ghi chú cần giữ nguyên qua 2 lần sửa chính tả');
    expect(restampedS3?.overrides.budget_pricing).toBe('pass');

    // (d) Non-transcript redaction (title/results redacted, signature unchanged): redactionRevision wipes UI
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
    });
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 2,
      redactionRevision: 1,
      transcriptSignature: 'text:1:s3-typo',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    typoTree = renderWithDriver(MobileCallScorecardCard, {
      ...typoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 2,
      redactionRevision: 1,
      transcriptSignature: 'text:1:s3-typo',
    });
    const [noteAfterTitleRedaction] = findElements(
      typoTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterTitleRedaction?.props.value).toBe('');

    // (c) Empty scorecard -> word replace (S1 -> S2 before bump) -> write note -> redaction (S2 -> S3)
    resetHookDriver();
    const emptyTypoProps = {
      ...baseProps,
      meetingId: MEETING_2,
      transcriptSignature: 'text:1:empty-s1',
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 0,
      redactionRevision: 0,
    };
    let emptyTree = renderWithDriver(MobileCallScorecardCard, emptyTypoProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    emptyTree = renderWithDriver(MobileCallScorecardCard, emptyTypoProps);

    // Open modal on empty scorecard -> S2 arrives before rev bump -> rev bump lands -> modal closes
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: true,
    });
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: true,
      transcriptSignature: 'text:1:empty-s2',
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: true,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:empty-s2',
    });
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:empty-s2',
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    // User now writes & saves a note under S2
    const [s2Input] = findElements(
      emptyTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (s2Input!.props.onChangeText as (v: string) => void)('Ghi chú viết sau khi sửa chính tả');
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:empty-s2',
    });
    const [s2SaveBtn] = findElements(
      emptyTree,
      (el) => el.type === uiStubs.SecondaryButton && el.props.label === 'Lưu ghi chú',
    );
    (s2SaveBtn!.props.onPress as () => void)();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();

    // Remote redaction S2 -> S3 (NO redactionRevision bump on this device, NO edit bump) -> MUST wipe UI & cache!
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
    });
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:empty-s3-redacted',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    emptyTree = renderWithDriver(MobileCallScorecardCard, {
      ...emptyTypoProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:empty-s3-redacted',
    });
    const [s3Input] = findElements(
      emptyTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(s3Input?.props.value).toBe('');
    expect(
      await cache.loadMeetingScorecard({
        serverUrl: SERVER_A,
        orgSlug: ORG_A,
        userId: USER_A,
        meetingId: MEETING_2,
        transcriptSignature: 'text:1:empty-s3-redacted',
      }),
    ).toBeNull();

    // (e) Word replace whose transcript refetch fails (evictMeeting ran, revision bumped while
    // signature stays S1) MUST keep note/overrides in UI, re-save under S1, and restamp when S2 arrives.
    await cache.saveMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:refetch-fail-s1',
      rubricId: 'sales_bant_vn',
      overrides: { need_pain: 'pass' },
      coachingNote: 'Ghi chú giữ nguyên khi tải lại bản nháp bị lỗi',
      savedAt: Date.now(),
    });
    resetHookDriver();
    const refetchFailProps = {
      ...baseProps,
      transcriptSignature: 'text:1:refetch-fail-s1',
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 0,
      redactionRevision: 0,
    };
    let rfTree = renderWithDriver(MobileCallScorecardCard, refetchFailProps);
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    rfTree = renderWithDriver(MobileCallScorecardCard, refetchFailProps);

    rfTree = renderWithDriver(MobileCallScorecardCard, {
      ...refetchFailProps,
      preserveOnTranscriptEdit: true,
    });
    // Modal evicts disk entry, refetch fails (sig stays S1), onReplaced bumps revision
    await cache.evictMeeting({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
    });
    rfTree = renderWithDriver(MobileCallScorecardCard, {
      ...refetchFailProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:refetch-fail-s1',
    });
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    rfTree = renderWithDriver(MobileCallScorecardCard, {
      ...refetchFailProps,
      preserveOnTranscriptEdit: false,
      transcriptEditRevision: 1,
      transcriptSignature: 'text:1:refetch-fail-s1',
    });
    const [noteAfterFailedRefetch] = findElements(
      rfTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    expect(noteAfterFailedRefetch?.props.value).toBe('Ghi chú giữ nguyên khi tải lại bản nháp bị lỗi');
    const savedUnderS1 = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_1,
      transcriptSignature: 'text:1:refetch-fail-s1',
    });
    expect(savedUnderS1?.coachingNote).toBe('Ghi chú giữ nguyên khi tải lại bản nháp bị lỗi');

    // (f) Weekly executive summary marks partial/capped facts (cut: true) accurately in model,
    // share text, and offline cache round-trip, and never labels filtered count as total meetings.
    const cappedFacts: DigestFacts = {
      days: 7,
      cut: true,
      empty: false,
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Họp giao ban quý',
          startedAt: '2026-12-20T09:00:00Z',
          decisions: Array.from({ length: 30 }, (_, i) => `Quyết định #${i + 1}`),
          items: Array.from({ length: 30 }, (_, i) => ({
            id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
            title: `Đầu việc #${i + 1}`,
            who: i === 0 ? '' : 'Minh',
            whoUserId: i === 0 ? null : USER_A,
            assigneeSeat: i === 0 ? null : 'Kinh doanh',
            when: '10/12',
            whenDate: '2026-12-10',
            due: '2026-12-10T10:00:00Z',
            assigned: i !== 0,
            taskStatus: i === 0 ? null : 'todo',
          })),
        },
      ],
    };
    const partialVi = computeWeeklyExecutiveSummary({
      facts: cappedFacts,
      locale: 'vi',
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
    });
    expect(partialVi?.isPartial).toBe(true);
    expect(partialVi?.publishedDecisionsCount).toBe(30);
    expect(partialVi?.openItemsCount).toBe(30);
    expect(partialVi?.shareText).toContain('Cuộc họp có quyết định/việc mở: 1');
    expect(partialVi?.shareText).not.toContain('Tổng số cuộc họp');
    expect(partialVi?.shareText).toContain('Quyết định đã xuất bản: 30+');
    expect(partialVi?.shareText).toContain('Việc còn mở: 30+');
    expect(partialVi?.shareText).toContain('chưa đầy đủ');

    const savedPartial = await cache.saveWeeklySummary({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      summary: partialVi!,
      savedAt: Date.now(),
    });
    expect(savedPartial?.isPartial).toBe(true);
    const loadedPartial = await cache.loadWeeklySummary(SERVER_A, ORG_A, USER_A);
    expect(loadedPartial?.isPartial).toBe(true);
    expect(loadedPartial?.shareText).toContain('Việc còn mở: 30+');

    // (g) Unsaved dirty coaching note still flushes on unmount/background even if transcriptLoading
    // flipped to true while reconnecting.
    resetHookDriver();
    const loadingFlushProps = {
      ...baseProps,
      meetingId: MEETING_2,
      transcriptSegments: [] as MeetingTranscriptSegment[],
      transcriptSignature: 'none',
      transcriptLoading: false,
      isReadOnly: true,
    };
    let lfTree = renderWithDriver(MobileCallScorecardCard, loadingFlushProps);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    lfTree = renderWithDriver(MobileCallScorecardCard, loadingFlushProps);
    const [lfInput] = findElements(
      lfTree,
      (el) => el.props.testID === 'scorecard-coaching-note-input',
    );
    (lfInput!.props.onChangeText as (v: string) => void)('Ghi chú khi đang tải lại bản chép lời');
    lfTree = renderWithDriver(MobileCallScorecardCard, {
      ...loadingFlushProps,
      isReadOnly: false,
      transcriptLoading: true,
    });
    // User leaves screen while transcriptLoading is true -> unmount flush MUST still save under 'none'
    resetHookDriver();
    for (let i = 0; i < 15; i += 1) await Promise.resolve();
    const savedWhileLoading = await cache.loadMeetingScorecard({
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
      meetingId: MEETING_2,
      transcriptSignature: 'none',
      allowUnloadedTranscript: true,
    });
    expect(savedWhileLoading?.coachingNote).toBe('Ghi chú khi đang tải lại bản chép lời');
  });
});
