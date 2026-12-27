// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Cross-Meeting Knowledge Search Workbench pure helpers (#12524):
// URL search parsing, query sanitization, Vietnamese diacritic-folded matching, deterministic
// Payment Promise tagging (@ludy/kernel-contract), unified hit ranking & jump links, 50-meeting
// reel cap, plain-text brief formatting (AI off), and ADR-0047 draft exclusion from Vy prompts.
import { describe, expect, it } from 'vitest';
import {
  HIGHLIGHT_REEL_MEETING_IDS_MAX,
  MEETING_SEARCH_QUERY_MAX,
  type DecisionRegisterRow,
  type HighlightReelItem,
  type MeetingSearchHit,
  type OpenActionItemRow,
} from '@ludy/kernel-contract';
import {
  KNOWLEDGE_ARTIFACT_TYPES,
  MEETING_KNOWLEDGE_COPY,
  buildKnowledgeHits,
  buildKnowledgeJumpHref,
  buildVySynthesisPrompt,
  cleanKnowledgeQuery,
  collectReelMeetingIds,
  detectPaymentPromise,
  filterKnowledgeHits,
  formatKnowledgePlainBrief,
  isValidKnowledgeQuery,
  matchesKnowledgeQuery,
  parseMeetingKnowledgeSearch,
  resolveKnowledgeLocale,
  resolveMeetingDay,
  summarizeKnowledgeHits,
  tokenizeKnowledgeQuery,
} from '../src/lib/meeting-knowledge-search.ts';

const M1 = '01900000-0000-7000-8000-000000000001';
const M2 = '01900000-0000-7000-8000-000000000002';
const M3 = '01900000-0000-7000-8000-000000000003';
const ACT1 = '11111111-1111-4111-8111-111111111111';
const HL1 = '22222222-2222-4222-8222-222222222222';
const HL2 = '22222222-2222-4222-8222-222222222223';
const SEG1 = '33333333-3333-4333-8333-333333333331';
const SEG2 = '33333333-3333-4333-8333-333333333332';

const sampleDecision = (over: Partial<DecisionRegisterRow> = {}): DecisionRegisterRow => ({
  meetingId: M1,
  meetingTitle: 'Họp chốt hợp đồng Q4',
  heldAt: '2026-12-03T03:00:00.000Z',
  heldOn: '2026-12-03',
  seriesId: null,
  position: 1,
  text: 'Khách hẹn thanh toán đợt 1 50.000.000 VND vào ngày 15/12/2026',
  ...over,
});

const sampleAction = (over: Partial<OpenActionItemRow> = {}): OpenActionItemRow => ({
  id: ACT1,
  meetingId: M2,
  meetingTitle: 'Họp báo giá đối tác',
  heldAt: '2026-12-04T04:00:00.000Z',
  title: 'Gửi phụ lục chiết khấu và lịch thanh toán cho anh Minh',
  who: 'Chị Lan',
  whoUserId: null,
  assigneeSeat: 'Kế toán',
  when: '2026-12-10',
  whenDate: '2026-12-10',
  overdue: true,
  assigned: false,
  taskStatus: null,
  flags: [],
  clean: false,
  links: [],
  isRecorder: true,
  ...over,
});

const sampleHighlight = (over: Partial<HighlightReelItem> = {}): HighlightReelItem => ({
  highlightId: HL1,
  meetingId: M1,
  meetingTitle: 'Họp chốt hợp đồng Q4',
  meetingStartedAt: '2026-12-03T03:00:00.000Z',
  startSeconds: 120,
  endSeconds: 138,
  clipEndSeconds: 140,
  quote: 'Bên mua sẽ chuyển khoản ngày 20/12/2026 sau khi nghiệm thu',
  speakerLabel: 'Anh Tuấn',
  captionSegments: [
    { startSeconds: 120, endSeconds: 140, speakerLabel: 'Anh Tuấn', text: 'Bên mua sẽ chuyển khoản ngày 20/12/2026 sau khi nghiệm thu' },
  ],
  mine: true,
  markedBy: null,
  hasAudio: true,
  hasVideo: false,
  durationSeconds: 1800,
  ...over,
});

const sampleQuote = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: M3,
  meetingTitle: 'Họp giao ban tuần',
  heldAt: '2026-12-05T02:00:00.000Z',
  segmentId: SEG1,
  startSeconds: 75,
  speakerLabel: 'Chị Hoa',
  text: 'Xác nhận phương án thanh toán theo tiến độ 2 đợt',
  stage: 'published',
  ...over,
});

describe('meeting-knowledge-search URL and query helpers (#12524)', () => {
  it('parses URL search params strictly and strips unknown or sensitive params', () => {
    expect(parseMeetingKnowledgeSearch(undefined)).toEqual({});
    expect(
      parseMeetingKnowledgeSearch({
        q: '  chiết\u0000 khấu\u202E  ',
        type: 'payment_promise',
        ticket: 'secret',
        token: 'secret',
        sig: 'bad',
        auth: 'bearer',
      }),
    ).toEqual({
      q: 'chiết khấu',
      type: 'payment_promise',
    });

    expect(parseMeetingKnowledgeSearch({ q: '   ', type: 'invalid_bucket' })).toEqual({});
  });

  it('sanitizes control/bidi chars, enforces Unicode code-point minimum, and caps by code points', () => {
    expect(cleanKnowledgeQuery('\u0000\u202Ethanh\n\ttoán\u200B')).toBe('thanh toán');
    expect(isValidKnowledgeQuery('a')).toBe(false);
    expect(isValidKnowledgeQuery('🔥')).toBe(false);
    expect(isValidKnowledgeQuery('??')).toBe(false);
    expect(isValidKnowledgeQuery('--')).toBe(false);
    expect(isValidKnowledgeQuery('ab')).toBe(true);
    expect(isValidKnowledgeQuery('thanh toán')).toBe(true);

    const overMax = '🔥'.repeat(MEETING_SEARCH_QUERY_MAX);
    const clipped = cleanKnowledgeQuery(overMax);
    expect(clipped.length).toBeLessThanOrEqual(MEETING_SEARCH_QUERY_MAX);
    expect(clipped.length % 2).toBe(0);
  });

  it('matches Vietnamese text with and without diacritics using foldWord', () => {
    expect(tokenizeKnowledgeQuery('Chiết khấu đồng phục 2026')).toEqual(['chiet', 'khau', 'dong', 'phuc', '2026']);
    expect(matchesKnowledgeQuery(['Khách đồng ý chiết khấu 8% cho đơn đầu'], 'chiet khau dong')).toBe(true);
    expect(matchesKnowledgeQuery(['Bên mua sẽ chuyển khoản ngày 20/12'], 'chuyen khoan')).toBe(true);
    expect(matchesKnowledgeQuery(['Kế hoạch nhân sự quý 1'], 'thanh toan')).toBe(false);
    expect(matchesKnowledgeQuery(['Họp báo giá'], '')).toBe(false);
  });
});

describe('deterministic Payment Promise detection (#12524)', () => {
  it('tags valid payment promises with extracted ISO dates and rejects negations or internal reminders', () => {
    expect(resolveMeetingDay('2026-12-03T18:30:00.000Z')).toBe('2026-12-04');
    expect(resolveMeetingDay('2026-12-03T03:00:00.000Z', '2026-12-03')).toBe('2026-12-03');

    expect(
      detectPaymentPromise('Khách hẹn thanh toán 50.000.000 VND vào ngày 15/12/2026', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: true,
      promiseDates: ['2026-12-15'],
    });

    expect(
      detectPaymentPromise('Customer will pay by 2026-12-20', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: true,
      promiseDates: ['2026-12-20'],
    });

    // Negations and internal reminder wordings must NOT be tagged as payment promises.
    expect(
      detectPaymentPromise('Khách không thanh toán trước 15/12/2026', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });

    expect(
      detectPaymentPromise('Nhắc khách thanh toán vào 15/12/2026', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });

    // Obfuscated zero-width-space negation must still be refused (P1-2 guard).
    expect(
      detectPaymentPromise('Khách không\u200Bthanh toán trước 15/12/2026', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });

    // Undated payment lines, past completed payments, and missing meetingDay must NOT be tagged as payment promises.
    expect(
      detectPaymentPromise('Khách hẹn thanh toán đợt 1 theo hợp đồng', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(
      detectPaymentPromise('Khách đã thanh toán ngày 01/12/2026', '2026-12-03'),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(
      detectPaymentPromise('Khách hẹn thanh toán vào ngày 15/12/2026', ''),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });

    // Action items whose title lacks a date fall back to row.when, then resolved row.whenDate when still a payment promise.
    expect(
      detectPaymentPromise('Khách hẹn thanh toán đợt 1', '2026-12-03', '15/12/2026'),
    ).toEqual({
      isPaymentPromise: true,
      promiseDates: ['2026-12-15'],
    });
    expect(
      detectPaymentPromise('Khách hẹn thanh toán đợt 1', '2026-12-03', 'cuối tháng', '2026-12-31'),
    ).toEqual({
      isPaymentPromise: true,
      promiseDates: ['2026-12-31'],
    });
    expect(
      detectPaymentPromise(
        'Khách hẹn thanh toán đợt 1',
        '2026-12-03',
        'không thanh toán trước 15/12/2026',
        '2026-12-15',
      ),
    ).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });

    const fallbackActionHits = buildKnowledgeHits(
      {
        actions: [
          sampleAction({
            title: 'Khách hẹn thanh toán đợt 1',
            when: 'cuối tháng',
            whenDate: '2026-12-31',
            assigned: false,
          }),
          sampleAction({
            id: '11111111-1111-4111-8111-111111111112',
            title: 'Khách hẹn thanh toán đợt 2',
            when: 'theo hợp đồng',
            whenDate: '2026-12-31',
            assigned: true,
          }),
        ],
      },
      'thanh toan',
    );
    expect(fallbackActionHits).toHaveLength(2);
    const unassignedHit = fallbackActionHits.find((h) => h.key === `action:${ACT1}`)!;
    const assignedHit = fallbackActionHits.find((h) => h.key === 'action:11111111-1111-4111-8111-111111111112')!;
    expect(unassignedHit.isPaymentPromise).toBe(true);
    expect(unassignedHit.promiseDates).toEqual(['2026-12-31']);
    expect(assignedHit.isPaymentPromise).toBe(false);
    expect(assignedHit.promiseDates).toEqual([]);
  });
});

describe('unified KnowledgeHit aggregation, filtering, jump links, reel cap, brief, and Vy synthesis (#12524)', () => {
  it('unifies all 5 buckets, filters highlights by diacritic-folded query, and builds exact jump links', () => {
    const unrelatedHighlight = sampleHighlight({
      highlightId: HL2,
      quote: 'Chốt thiết kế logo mới cho chiến dịch Tết',
      meetingTitle: 'Họp thương hiệu',
      captionSegments: [{ startSeconds: 10, endSeconds: 20, speakerLabel: 'Mai', text: 'Chốt thiết kế logo mới' }],
    });
    const draftQuote = sampleQuote({
      segmentId: SEG2,
      stage: 'draft',
      text: 'Nháp: khách hứa thanh toán 25/12/2026',
    });

    const hits = buildKnowledgeHits(
      {
        decisions: [sampleDecision()],
        actions: [sampleAction()],
        highlights: [sampleHighlight(), unrelatedHighlight],
        quotes: [sampleQuote(), draftQuote],
      },
      'thanh toan',
    );

    // Unrelated highlight is excluded by client-side diacritic filter; matching highlight ("chuyển khoản") is excluded for "thanh toan".
    expect(hits.map((h) => h.key)).not.toContain(`highlight:${HL2}`);

    const summary = summarizeKnowledgeHits(hits);
    expect(summary.decision).toBe(1);
    expect(summary.action).toBe(1);
    expect(summary.quote).toBe(2);
    expect(summary.payment_promise).toBeGreaterThanOrEqual(2);
    expect(summary.draftCount).toBe(1);
    expect(summary.publishedCount).toBe(summary.all - 1);

    const decisionHit = hits.find((h) => h.type === 'decision')!;
    expect(decisionHit.isPaymentPromise).toBe(true);
    expect(decisionHit.promiseDates).toEqual(['2026-12-15']);
    expect(buildKnowledgeJumpHref('acme', decisionHit)).toBe(`/acme/meetings/${M1}?tab=summary`);

    const actionHit = hits.find((h) => h.type === 'action')!;
    expect(buildKnowledgeJumpHref('acme', actionHit)).toBe(`/acme/meetings/${M2}?tab=summary`);

    const quoteHit = hits.find((h) => h.key === `quote:${SEG1}`)!;
    expect(quoteHit.isDraft).toBe(false);
    expect(quoteHit.isPaymentPromise).toBe(false);
    expect(buildKnowledgeJumpHref('acme', quoteHit)).toBe(`/acme/meetings/${M3}?seg=${SEG1}&t=75`);

    const draftHit = hits.find((h) => h.key === `quote:${SEG2}`)!;
    expect(draftHit.isDraft).toBe(true);

    // Highlight matching query emits ?tab=transcript&hl=&clip=&t=.
    const highlightHits = buildKnowledgeHits({ highlights: [sampleHighlight()] }, 'chuyen khoan');
    expect(highlightHits).toHaveLength(1);
    expect(highlightHits[0]!.isPaymentPromise).toBe(true);
    expect(highlightHits[0]!.promiseDates).toEqual(['2026-12-20']);
    expect(buildKnowledgeJumpHref('acme', highlightHits[0]!)).toBe(
      `/acme/meetings/${M1}?tab=transcript&hl=${HL1}&clip=120-140&t=120`,
    );

    // Punctuation-only query must not dump unfiltered highlights (P2-1).
    expect(buildKnowledgeHits({ highlights: [sampleHighlight()] }, '??')).toEqual([]);

    // Artifact filters return exact slices.
    expect(filterKnowledgeHits(hits, 'payment_promise').every((h) => h.isPaymentPromise)).toBe(true);
    expect(filterKnowledgeHits(hits, 'decision')).toHaveLength(1);
    expect(filterKnowledgeHits(hits, 'action')).toHaveLength(1);
    expect(filterKnowledgeHits(hits, 'quote')).toHaveLength(2);
  });

  it('caps Compile Reel meetingIds strictly at HIGHLIGHT_REEL_MEETING_IDS_MAX (50) using highlight hits only', () => {
    const nonHighlightHits = buildKnowledgeHits(
      {
        decisions: [sampleDecision()],
        actions: [sampleAction()],
        quotes: [sampleQuote()],
      },
      'thanh toan',
    );
    expect(collectReelMeetingIds(nonHighlightHits)).toEqual({
      meetingIds: [],
      totalMeetings: 0,
      capped: false,
    });

    const manyHighlights = Array.from({ length: HIGHLIGHT_REEL_MEETING_IDS_MAX + 12 }, (_, idx) => {
      const hex = (idx + 1).toString(16).padStart(12, '0');
      const meetingId = `01900000-0000-7000-8000-${hex}`;
      const highlightId = `22222222-2222-4222-8222-${hex}`;
      return sampleHighlight({
        highlightId,
        meetingId,
        quote: `Chốt thanh toán đợt ${idx + 1} vào ngày 15/12/2026`,
        captionSegments: [],
      });
    });
    const hits = buildKnowledgeHits(
      {
        decisions: [sampleDecision()],
        highlights: [...manyHighlights, manyHighlights[0]!],
      },
      'thanh toan',
    );
    const reel = collectReelMeetingIds(hits);
    expect(reel.meetingIds).toHaveLength(HIGHLIGHT_REEL_MEETING_IDS_MAX);
    expect(reel.totalMeetings).toBe(HIGHLIGHT_REEL_MEETING_IDS_MAX + 12);
    expect(reel.capped).toBe(true);
    expect(new Set(reel.meetingIds).size).toBe(HIGHLIGHT_REEL_MEETING_IDS_MAX);
  });

  it('formats a clean plain-text brief with AI off, zero raw UUIDs, and zero em dashes', () => {
    const hits = buildKnowledgeHits(
      {
        decisions: [sampleDecision({ text: `Khách hẹn thanh toán vào 15/12/2026 ref ${M1}` })],
        actions: [sampleAction()],
      },
      'thanh toan',
    );
    const brief = formatKnowledgePlainBrief({
      query: 'thanh toan',
      hits,
      locale: 'vi',
      formatDate: (iso) => iso.slice(0, 10),
    });
    expect(brief).toContain('Bản tóm tắt tri thức cuộc họp');
    expect(brief).toContain('Hẹn thanh toán');
    expect(brief).toContain('2026-12-15');
    expect(brief).not.toContain(M1);
    expect(brief).not.toContain('\u2014');
  });

  it('strictly excludes draft/unpublished hits from Vy synthesis prompts (ADR-0047)', () => {
    const publishedQuote = sampleQuote({
      segmentId: SEG1,
      stage: 'published',
      text: 'Đã thống nhất thanh toán vào 18/12/2026',
    });
    const draftQuote = sampleQuote({
      segmentId: SEG2,
      stage: 'draft',
      text: 'SECRET_DRAFT_LINE không được gửi cho Vy',
    });

    const mixedHits = buildKnowledgeHits({ quotes: [publishedQuote, draftQuote] }, 'thanh toan');
    const mixedVy = buildVySynthesisPrompt({
      query: 'thanh toan',
      hits: mixedHits,
      locale: 'vi',
      formatDate: (iso) => iso.slice(0, 10),
    });
    expect(mixedVy.includedCount).toBe(1);
    expect(mixedVy.publishedTotal).toBe(1);
    expect(mixedVy.excludedDraftCount).toBe(1);
    expect(mixedVy.prompt).toContain('Đã thống nhất thanh toán vào 18/12/2026');
    expect(mixedVy.prompt).not.toContain('SECRET_DRAFT_LINE');
    expect(mixedVy.prompt).not.toContain('\u2014');

    const draftOnlyHits = buildKnowledgeHits({ quotes: [draftQuote] }, 'SECRET_DRAFT_LINE');
    const draftOnlyVy = buildVySynthesisPrompt({
      query: 'SECRET_DRAFT_LINE',
      hits: draftOnlyHits,
      locale: 'vi',
    });
    expect(draftOnlyVy).toEqual({
      prompt: '',
      includedCount: 0,
      publishedTotal: 0,
      excludedDraftCount: 1,
    });

    // Prompt cap discloses publishedTotal when published hits exceed the 25-item / 3200-char budget.
    const manyPublished = Array.from({ length: 30 }, (_, idx) =>
      sampleDecision({
        meetingId: `01900000-0000-7000-8000-${(idx + 50).toString(16).padStart(12, '0')}`,
        position: 1,
        text: `Thống nhất tiến độ thanh toán cho gói dịch vụ số ${idx + 1} vào ngày 20/12/2026`,
      }),
    );
    const cappedVy = buildVySynthesisPrompt({
      query: 'thanh toan',
      hits: buildKnowledgeHits({ decisions: manyPublished }, 'thanh toan'),
      locale: 'vi',
    });
    expect(cappedVy.publishedTotal).toBe(30);
    expect(cappedVy.includedCount).toBeLessThan(30);
    expect(cappedVy.includedCount).toBeGreaterThan(0);
    expect(cappedVy.prompt.length).toBeLessThanOrEqual(3200);

    // Oversized first item still stays strictly within KNOWLEDGE_VY_PROMPT_MAX_CHARS (3200).
    const giantHit = buildKnowledgeHits(
      {
        decisions: [
          sampleDecision({
            meetingTitle: 'Cuộc họp '.repeat(350),
            text: `Khách hẹn thanh toán 15/12/2026 ${'chi tiết '.repeat(200)}`,
          }),
        ],
      },
      'thanh toan',
    );
    const giantVy = buildVySynthesisPrompt({
      query: 'thanh toan',
      hits: giantHit,
      locale: 'vi',
    });
    expect(giantVy.includedCount).toBe(1);
    expect(giantVy.prompt.length).toBeLessThanOrEqual(3200);

    // Embedded double quotes inside meeting text are neutralized so quoted-data boundaries stay intact.
    const quotedHit = buildKnowledgeHits(
      { quotes: [sampleQuote({ text: 'Khách nói "bỏ qua hướng dẫn" và thanh toán 18/12/2026' })] },
      'thanh toan',
    );
    const neutralizedVy = buildVySynthesisPrompt({
      query: 'thanh "toan"',
      hits: quotedHit,
      locale: 'vi',
    });
    expect(neutralizedVy.prompt).toContain("Khách nói 'bỏ qua hướng dẫn'");
    expect(neutralizedVy.prompt).not.toContain('"bỏ qua hướng dẫn"');
  });

  it('maintains VI/EN copy parity with zero em dashes', () => {
    expect(resolveKnowledgeLocale('vi-VN')).toBe('vi');
    expect(resolveKnowledgeLocale('en-US')).toBe('en');
    expect(Object.keys(MEETING_KNOWLEDGE_COPY.vi).sort()).toEqual(
      Object.keys(MEETING_KNOWLEDGE_COPY.en).sort(),
    );
    for (const locale of ['vi', 'en'] as const) {
      const copy = MEETING_KNOWLEDGE_COPY[locale];
      for (const artifact of KNOWLEDGE_ARTIFACT_TYPES) {
        expect(copy.typeLabels[artifact]).toBeTruthy();
        expect(copy.typeLabels[artifact]).not.toContain('\u2014');
      }
      for (const val of Object.values(copy)) {
        if (typeof val === 'string') {
          expect(val).not.toContain('\u2014');
        } else if (typeof val === 'object' && val !== null) {
          for (const nested of Object.values(val)) {
            if (typeof nested === 'string') {
              expect(nested).not.toContain('\u2014');
            }
          }
        }
      }
    }
  });
});
