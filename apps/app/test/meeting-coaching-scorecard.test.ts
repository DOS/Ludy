// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the deterministic Meeting Coaching & Sales Scorecard engine (#12444):
// talk-to-listen balance, >90s longest monologue detection with jump timestamps, question cadence,
// optional speaking-style snapshot, 5-point VI/EN diacritic-safe checklist, ADR-0047 non-recorder
// visibility filtering, BiDi/UUID sanitization, and zero em dashes.
import { describe, expect, it } from 'vitest';
import type {
  ActionItemView,
  MeetingLink,
  MeetingResults,
  SpeakingStyle,
  TranscriptSegment,
} from '@ludy/kernel-contract';
import {
  LONGEST_MONOLOGUE_ALERT_SECONDS,
  SCORECARD_COPY,
  buildMeetingCoachingScorecard,
  buildVyCoachingPrompt,
  formatCoachingScorecardText,
  formatScorecardClock,
  normalizeScorecardText,
} from '../src/lib/meeting-coaching-scorecard.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012444';
const DEAL_ID = '11111111-1111-4111-8111-111111112444';
const USER_ID = '22222222-2222-4222-8222-222222222444';
const ITEM_ID = '33333333-3333-4333-8333-333333332444';

let seq = 0;
function makeSeg(
  speakerLabel: string,
  startSeconds: number,
  endSeconds: number,
  text: string,
  stage: 'published' | 'draft' = 'published',
): TranscriptSegment {
  seq += 1;
  return {
    id: `seg-${seq}`,
    startSeconds,
    endSeconds,
    speakerLabel,
    text,
    stage,
    corrected: false,
    source: 'ludy',
  };
}

function makeActionItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: ITEM_ID,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá chi tiết gói tiêu chuẩn',
    who: 'Chị Lan',
    whoUserId: USER_ID,
    when: 'Thứ Sáu tuần này',
    whenDate: '2026-12-26',
    transcriptSeconds: 245,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: false,
    draft: null,
    published: {
      id: 'res-pub-1',
      feature: 'manual',
      stage: 'published',
      summary: 'Khách hàng nêu rõ nhu cầu chuẩn hóa báo giá và lo ngại về chi phí triển khai.',
      decisions: ['Chốt gửi báo giá trước thứ Sáu.'],
      tainted: false,
    },
    items: [makeActionItem()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

const DEAL_LINK: MeetingLink = {
  id: '44444444-4444-4444-8444-444444442444',
  meetingId: MEETING_ID,
  kind: 'deal',
  targetId: DEAL_ID,
  label: null,
  createdBy: USER_ID,
  createdAt: '2026-12-24T08:00:00.000Z',
};

const SPEAKING_STYLE_PUBLISHED: SpeakingStyle = {
  meetingId: MEETING_ID,
  stage: 'published',
  speakers: [
    {
      speaker: 'Chị Lan',
      seconds: 120,
      words: 280,
      wordsPerMinute: 140,
      fillerWords: 6,
      fillerShare: 6 / 280,
      fillerTop: [{ word: 'ờ', count: 4 }],
      longestStretchSeconds: 50,
    },
    {
      speaker: 'Anh Minh',
      seconds: 60,
      words: 120,
      wordsPerMinute: 120,
      fillerWords: 4,
      fillerShare: 4 / 120,
      fillerTop: [{ word: 'à', count: 4 }],
      longestStretchSeconds: 30,
    },
  ],
};

describe('meeting-coaching-scorecard pure engine (#12444)', () => {
  it('returns null when no valid visible timed segment exists', () => {
    expect(
      buildMeetingCoachingScorecard({
        meetingTitle: 'Cuộc họp trống',
        segments: [],
        isRecorder: true,
      }),
    ).toBeNull();

    expect(
      buildMeetingCoachingScorecard({
        meetingTitle: 'Lỗi thời gian',
        segments: [
          makeSeg('Lan', 10, 10, 'Độ dài bằng 0'),
          makeSeg('Lan', 20, 15, 'Kết thúc trước bắt đầu'),
          makeSeg('Lan', Number.NaN, 30, 'NaN start'),
          makeSeg('Lan', 0, 10, '   '),
        ],
        isRecorder: true,
      }),
    ).toBeNull();
  });

  it('works deterministically with a single valid timed segment', () => {
    const model = buildMeetingCoachingScorecard({
      meetingTitle: 'Ghi chú nhanh',
      segments: [makeSeg('Chị Lan', 5, 35, 'Hôm nay mình cần rà lại nhu cầu khách hàng.')],
      isRecorder: false,
    });
    expect(model).not.toBeNull();
    expect(model!.mode).toBe('general');
    expect(model!.speakerCount).toBe(1);
    expect(model!.balanceStatus).toBe('single_speaker');
    expect(model!.topSpeaker.percent).toBe(100);
    expect(model!.questionCadence.questionsPer10Min).toBeNull();
    expect(model!.checklist.find((i) => i.id === 'needs')?.status).toBe('partial');
    expect(model!.checklist.find((i) => i.id === 'needs')?.citation?.startSeconds).toBe(5);
  });

  it('detects balanced dialogue vs single-speaker dominance (>= 70%) and >90s longest monologue with exact startSeconds', () => {
    const balanced = buildMeetingCoachingScorecard({
      meetingTitle: 'Trao đổi khách hàng',
      segments: [
        makeSeg('Chị Lan', 0, 60, 'Anh cho em hỏi nhu cầu bên mình hiện tại ra sao?'),
        makeSeg('Anh Minh', 60, 120, 'Bên anh đang gặp khó khăn quản lý đơn hàng và tiến độ giao hàng.'),
      ],
      isRecorder: false,
    });
    expect(balanced).not.toBeNull();
    expect(balanced!.balanceStatus).toBe('balanced');
    expect(balanced!.topSpeaker.percent).toBe(50);
    expect(balanced!.longestMonologue.durationSeconds).toBe(60);
    expect(balanced!.longestMonologue.exceedsThreshold).toBe(false);

    // Consecutive segments by the same speaker merge into a single continuous turn (> 90s).
    const dominant = buildMeetingCoachingScorecard({
      meetingTitle: 'Demo sản phẩm',
      segments: [
        makeSeg('Chị Lan', 0, 20, 'Chào anh Minh.'),
        makeSeg('Anh Minh', 20, 40, 'Chào em.'),
        makeSeg('Chị Lan', 45, 100, 'Em trình bày chi tiết bảng giá và phạm vi gói dịch vụ.'),
        makeSeg('Chị Lan', 95, 145, 'Ngoài ra gói này bao gồm hỗ trợ triển khai toàn bộ.'),
      ],
      isRecorder: false,
    });
    expect(dominant).not.toBeNull();
    expect(dominant!.balanceStatus).toBe('dominant');
    expect(dominant!.topSpeaker.percent).toBeGreaterThanOrEqual(70);
    // Overlapping [45, 100] and [95, 145] covers 100s (> 90s threshold), starting at 45s.
    expect(dominant!.longestMonologue.speaker).toBe('Chị Lan');
    expect(dominant!.longestMonologue.durationSeconds).toBe(100);
    expect(dominant!.longestMonologue.startSeconds).toBe(45);
    expect(dominant!.longestMonologue.exceedsThreshold).toBe(true);
    expect(LONGEST_MONOLOGUE_ALERT_SECONDS).toBe(90);

    // Exactly 90s and fractional 90.44s (displayed as 1:30) do not trigger >90s alert; 91.0s (1:31) does.
    const boundary = buildMeetingCoachingScorecard({
      segments: [makeSeg('Chị Lan', 10, 100.44, 'Đoạn nói hiển thị một phút ba mươi giây.')],
      isRecorder: false,
    });
    expect(boundary!.longestMonologue.exceedsThreshold).toBe(false);

    const overBoundary = buildMeetingCoachingScorecard({
      segments: [makeSeg('Chị Lan', 10, 101, 'Đoạn nói dài một phút ba mươi mốt giây.')],
      isRecorder: false,
    });
    expect(overBoundary!.longestMonologue.exceedsThreshold).toBe(true);
  });

  it('aggregates 5+ speakers into top 4 plus Others while keeping bar percentages at 100%', () => {
    const model = buildMeetingCoachingScorecard({
      segments: [
        makeSeg('An', 0, 35, 'Nội dung 1'),
        makeSeg('Bình', 35, 60, 'Nội dung 2'),
        makeSeg('Chi', 60, 80, 'Nội dung 3'),
        makeSeg('Dũng', 80, 92, 'Nội dung 4'),
        makeSeg('Em', 92, 97, 'Nội dung 5'),
        makeSeg('Phương', 97, 100, 'Nội dung 6'),
      ],
      isRecorder: false,
    });
    expect(model).not.toBeNull();
    expect(model!.barSegments).toHaveLength(5);
    expect(model!.barSegments[4]!.isOthers).toBe(true);
    const sum = model!.barSegments.reduce((acc, seg) => acc + seg.percent, 0);
    expect(sum).toBe(100);
  });

  it('computes 5-point SME Sales/Discovery checklist in Sales Call mode with clickable citations and speaking style', () => {
    const segments = [
      makeSeg('Chị Lan', 12, 42, 'Anh cho em hỏi nhu cầu và vấn đề lớn nhất bên mình hiện tại là gì?'),
      makeSeg('Anh Minh', 42, 75, 'Bên anh gặp khó khăn theo dõi công nợ và muốn biết báo giá gói chuẩn.'),
      makeSeg('Chị Lan', 75, 110, 'Ngân sách dự kiến khoảng 15 triệu đồng cho phạm vi 20 người dùng.'),
      makeSeg('Anh Minh', 110, 145, 'Anh hơi băn khoăn và lo ngại rủi ro khi chuyển dữ liệu cũ sang.'),
      makeSeg('Chị Lan', 145, 180, 'Bên em có lộ trình giảm thiểu rủi ro và khi nào bên anh dự kiến chốt tiến độ triển khai?'),
      makeSeg('Anh Minh', 180, 220, 'Tuần sau anh trình phê duyệt để quyết định triển khai trong tháng này.'),
      makeSeg('Chị Lan', 220, 260, 'Bước tiếp theo em sẽ gửi báo giá chi tiết vào thứ Sáu này nhé.'),
    ];

    const model = buildMeetingCoachingScorecard({
      meetingTitle: 'Tư vấn gói Enterprise',
      segments,
      isRecorder: false,
      results: makeResults(),
      links: [DEAL_LINK],
      speakingStyle: SPEAKING_STYLE_PUBLISHED,
    });

    expect(model).not.toBeNull();
    expect(model!.mode).toBe('sales');
    expect(model!.coveredCount).toBe(5);
    expect(model!.missingCount).toBe(0);
    expect(model!.checklist.map((c) => [c.id, c.status, c.citation?.startSeconds])).toEqual([
      ['needs', 'covered', 12],
      ['pricing', 'covered', 42],
      ['objections', 'covered', 110],
      ['timeline', 'covered', 145],
      ['next_step', 'covered', 245],
    ]);

    expect(model!.questionCadence.totalQuestions).toBe(2);
    expect(model!.questionCadence.questionsPer10Min).toBe(4.8);
    expect(model!.speakingStyle).toEqual({
      wordsPerMinute: 133,
      fillerShare: 10 / 400,
      fillerWords: 10,
      totalWords: 400,
      speakerCount: 2,
    });
  });

  it('strictly enforces ADR-0047 for non-recorders across transcript segments, minutes, action items, and speakingStyle', () => {
    const mixedSegments = [
      makeSeg('Chị Lan', 0, 30, 'Chào anh, hôm nay mình trao đổi tiến độ dự án.', 'published'),
      makeSeg(
        'Anh Minh (Nháp)',
        30,
        150,
        'Bản nháp riêng tư có báo giá 500 triệu và băn khoăn rủi ro bảo mật.',
        'draft',
      ),
    ];

    const mixedResults: MeetingResults = {
      meetingId: MEETING_ID,
      isRecorder: false,
      published: null,
      draft: {
        id: 'res-draft-1',
        feature: 'manual',
        stage: 'draft',
        summary: 'Bản nháp: báo giá và lo ngại rủi ro của khách hàng.',
        decisions: ['Chốt bước tiếp theo nháp'],
        tainted: false,
      },
      items: [
        makeActionItem({
          id: 'item-draft-1',
          stage: 'draft',
          title: 'Gửi báo giá nháp',
          who: 'Anh Minh',
          whenDate: '2026-12-30',
        }),
      ],
      transcriptDraft: 1,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };

    const draftSpeakingStyle: SpeakingStyle = {
      ...SPEAKING_STYLE_PUBLISHED,
      stage: 'draft',
    };

    // Non-recorder must see ONLY published segment (30s), zero draft speakers/monologue/checklist/style.
    const readerModel = buildMeetingCoachingScorecard({
      meetingTitle: 'Cuộc họp nội bộ',
      segments: mixedSegments,
      isRecorder: false,
      results: mixedResults,
      speakingStyle: draftSpeakingStyle,
    });
    expect(readerModel).not.toBeNull();
    expect(readerModel!.speakers.map((s) => s.speaker)).toEqual(['Chị Lan']);
    expect(readerModel!.longestMonologue.durationSeconds).toBe(30);
    expect(readerModel!.longestMonologue.exceedsThreshold).toBe(false);
    expect(readerModel!.checklist.find((i) => i.id === 'pricing')?.status).toBe('missing');
    expect(readerModel!.checklist.find((i) => i.id === 'objections')?.status).toBe('missing');
    expect(readerModel!.checklist.find((i) => i.id === 'next_step')?.status).toBe('missing');
    expect(readerModel!.speakingStyle).toBeNull();

    // Recorder sees draft + published data.
    const recorderModel = buildMeetingCoachingScorecard({
      meetingTitle: 'Cuộc họp nội bộ',
      segments: mixedSegments,
      isRecorder: true,
      results: mixedResults,
      speakingStyle: draftSpeakingStyle,
    });
    expect(recorderModel).not.toBeNull();
    expect(recorderModel!.speakers.map((s) => s.speaker)).toContain('Anh Minh (Nháp)');
    expect(recorderModel!.longestMonologue.durationSeconds).toBe(120);
    expect(recorderModel!.longestMonologue.exceedsThreshold).toBe(true);
    expect(recorderModel!.checklist.find((i) => i.id === 'pricing')?.status).toBe('covered');
    expect(recorderModel!.checklist.find((i) => i.id === 'next_step')?.status).toBe('covered');
    expect(recorderModel!.speakingStyle).not.toBeNull();
  });

  it('avoids Vietnamese diacritic collisions ("đặt qua app", "vẫn để") and unrelated decisions in next_step', () => {
    const collisionModel = buildMeetingCoachingScorecard({
      meetingTitle: 'Trao đổi vận hành',
      segments: [
        makeSeg('Anh Minh', 0, 30, 'Khách thường đặt qua app và hàng vẫn để ở kho cũ.'),
        makeSeg('Chị Lan', 30, 60, 'Vâng, hàng vẫn để ở đó để đặt qua hệ thống.'),
      ],
      isRecorder: false,
      results: makeResults({
        published: {
          id: 'res-static',
          feature: 'manual',
          stage: 'published',
          summary: 'Trao đổi quy trình đặt qua app.',
          decisions: ['Không giảm giá đợt này.'],
          tainted: false,
        },
        items: [],
      }),
    });
    expect(collisionModel).not.toBeNull();
    expect(collisionModel!.checklist.find((c) => c.id === 'needs')?.status).toBe('missing');
    expect(collisionModel!.checklist.find((c) => c.id === 'objections')?.status).toBe('missing');
    expect(collisionModel!.checklist.find((c) => c.id === 'next_step')?.status).toBe('missing');

    // Actual diacritic phrases and ASCII-only transcripts still match accurately.
    const positiveVi = buildMeetingCoachingScorecard({
      segments: [
        makeSeg('Anh Minh', 0, 30, 'Giá này đắt quá và vấn đề chính là tồn kho.'),
      ],
      isRecorder: false,
    });
    expect(positiveVi!.checklist.find((c) => c.id === 'needs')?.status).toBe('partial');
    expect(positiveVi!.checklist.find((c) => c.id === 'objections')?.status).toBe('partial');

    const asciiOnly = buildMeetingCoachingScorecard({
      segments: [
        makeSeg('Anh Minh', 0, 30, 'Gia nay dat qua va van de lon nhat la ton kho.'),
      ],
      isRecorder: false,
    });
    expect(asciiOnly!.checklist.find((c) => c.id === 'needs')?.status).toBe('partial');
    expect(asciiOnly!.checklist.find((c) => c.id === 'objections')?.status).toBe('partial');
  });

  it('matches diacritic checklist phrases ending with question marks while preserving question cadence (#12470)', () => {
    const model = buildMeetingCoachingScorecard({
      segments: [
        makeSeg('Anh Minh', 0, 20, 'Giá này đắt quá?'),
        makeSeg('Chị Lan', 20, 40, 'Đây có phải vấn đề?'),
        makeSeg('Anh Minh', 40, 60, 'Khách còn e ngại?'),
      ],
      isRecorder: false,
    });
    expect(model).not.toBeNull();
    expect(model!.checklist.find((c) => c.id === 'objections')?.status).toBe('covered');
    expect(model!.checklist.find((c) => c.id === 'objections')?.citation?.startSeconds).toBe(0);
    expect(model!.checklist.find((c) => c.id === 'needs')?.status).toBe('partial');
    expect(model!.checklist.find((c) => c.id === 'needs')?.citation?.startSeconds).toBe(20);
    expect(model!.questionCadence.totalQuestions).toBe(3);

    const negative = buildMeetingCoachingScorecard({
      segments: [
        makeSeg('Anh Minh', 0, 20, 'Đặt qua app?'),
        makeSeg('Chị Lan', 20, 40, 'Vẫn để ở kho?'),
      ],
      isRecorder: false,
    });
    expect(negative!.checklist.find((c) => c.id === 'needs')?.status).toBe('missing');
    expect(negative!.checklist.find((c) => c.id === 'objections')?.status).toBe('missing');
    expect(negative!.questionCadence.totalQuestions).toBe(2);
  });

  it('pairs next_step owner check with the same action item citation and keeps owner-only without cue partial (#12470)', () => {
    const plainSegments = [
      makeSeg('Chị Lan', 0, 30, 'Hôm nay mình rà lại tiến độ chung của nhóm.'),
    ];
    const cueSegments = [
      makeSeg('Chị Lan', 180, 210, 'Bước tiếp theo mình chốt gửi tài liệu nhé.'),
    ];
    const noCueResults = (items: ActionItemView[]) =>
      makeResults({
        published: {
          id: 'res-no-cue',
          feature: 'manual',
          stage: 'published',
          summary: 'Trao đổi vận hành định kỳ.',
          decisions: [],
          tainted: false,
        },
        items,
      });

    const unownedWithTs = makeActionItem({
      id: 'item-unowned-ts',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: 100,
    });
    const ownerOnlyNoTs = makeActionItem({
      id: 'item-owner-no-ts',
      who: 'Chị Lan',
      whoUserId: USER_ID,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });
    const ownerOnlyWithTs = makeActionItem({
      id: 'item-owner-ts',
      who: 'Anh Minh',
      whoUserId: USER_ID,
      when: '',
      whenDate: null,
      transcriptSeconds: 220,
    });
    const confirmedNoTs = makeActionItem({
      id: 'item-confirmed-no-ts',
      who: 'Chị Lan',
      whoUserId: USER_ID,
      when: 'Thứ Sáu',
      whenDate: '2026-12-26',
      transcriptSeconds: null,
    });
    const confirmedWithTs = makeActionItem({
      id: 'item-confirmed-ts',
      who: 'Chị Lan',
      whoUserId: USER_ID,
      when: 'Thứ Sáu',
      whenDate: '2026-12-26',
      transcriptSeconds: 260,
    });

    // Single owner-only item with its own timestamp, no due date, no transcript cue -> stays partial.
    const singleOwnerOnly = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([ownerOnlyWithTs]),
    });
    expect(singleOwnerOnly!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'partial',
      citation: { startSeconds: 220, speaker: 'Anh Minh' },
    });

    // Unowned item A timestamp must not pair with owner-only item B (no ts) and no cue -> partial, null citation.
    const unownedPlusOwnerNoTs = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, ownerOnlyNoTs]),
    });
    expect(unownedPlusOwnerNoTs!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'partial',
      citation: null,
    });

    // Unowned item A (100s) + owner-only item B (220s), no cue -> partial with item B citation (220s).
    const unownedPlusOwnerTs = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, ownerOnlyWithTs]),
    });
    expect(unownedPlusOwnerTs!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'partial',
      citation: { startSeconds: 220, speaker: 'Anh Minh' },
    });

    // Owner-only item corroborated by next-step transcript cue -> covered, using item B ts (220s) or cue ts (180s).
    const ownerCorroboratedWithTs = buildMeetingCoachingScorecard({
      segments: cueSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, ownerOnlyWithTs]),
    });
    expect(ownerCorroboratedWithTs!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'covered',
      citation: { startSeconds: 220, speaker: 'Anh Minh' },
    });

    const ownerCorroboratedCueFallback = buildMeetingCoachingScorecard({
      segments: cueSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, ownerOnlyNoTs]),
    });
    expect(ownerCorroboratedCueFallback!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'covered',
      citation: { startSeconds: 180, speaker: 'Chị Lan' },
    });

    // Confirmed owner+due item ignores earlier unowned item's timestamp.
    const confirmedUsesOwnTs = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, confirmedWithTs]),
    });
    expect(confirmedUsesOwnTs!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'covered',
      citation: { startSeconds: 260, speaker: 'Chị Lan' },
    });

    const confirmedNoTsDoesNotBorrowUnowned = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs, confirmedNoTs]),
    });
    expect(confirmedNoTsDoesNotBorrowUnowned!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'covered',
      citation: null,
    });

    // Single unowned item with timestamp stays partial and keeps its own citation.
    const unownedOnly = buildMeetingCoachingScorecard({
      segments: plainSegments,
      isRecorder: false,
      results: noCueResults([unownedWithTs]),
    });
    expect(unownedOnly!.checklist.find((c) => c.id === 'next_step')).toMatchObject({
      status: 'partial',
      citation: { startSeconds: 100, speaker: null },
    });
  });

  it('matches English and diacritic-stripped Vietnamese discovery signals accurately', () => {
    expect(normalizeScorecardText('Đánh giá Nhu Cầu & Báo Giá!')).toBe('danh gia nhu cau bao gia');

    const enModel = buildMeetingCoachingScorecard({
      meetingTitle: 'Discovery Call',
      segments: [
        makeSeg('Alice', 0, 40, 'What are your main pain points and requirements right now?'),
        makeSeg('Bob', 40, 80, 'Our budget is tight and we have concerns about migration risks.'),
        makeSeg('Alice', 80, 120, 'What is your target timeline and approval decision process?'),
        makeSeg('Bob', 120, 150, 'Next step is I will send the scope summary tomorrow.'),
      ],
      isRecorder: false,
    });
    expect(enModel).not.toBeNull();
    expect(enModel!.checklist.find((c) => c.id === 'needs')?.status).toBe('partial');
    expect(enModel!.checklist.find((c) => c.id === 'pricing')?.status).toBe('covered');
    expect(enModel!.checklist.find((c) => c.id === 'objections')?.status).toBe('partial');
    expect(enModel!.checklist.find((c) => c.id === 'timeline')?.status).toBe('partial');
    expect(enModel!.checklist.find((c) => c.id === 'next_step')?.status).toBe('partial');
  });

  it('strips BiDi/control chars and raw UUIDs in copied text and Vy prompt, with zero em dashes and full VI diacritics', () => {
    const model = buildMeetingCoachingScorecard({
      meetingTitle: `Trao đổi\u202E khách hàng (${MEETING_ID}) urn:uuid:${DEAL_ID}\u0007`,
      segments: [
        makeSeg(`Chị Lan\u202E ${USER_ID}`, 0, 100, 'Bên em gửi báo giá gói tiêu chuẩn nhé?'),
        makeSeg('Anh Minh', 100, 130, 'Anh cần xem lại tiến độ triển khai.'),
      ],
      isRecorder: false,
      links: [DEAL_LINK],
    });
    expect(model).not.toBeNull();

    const viText = formatCoachingScorecardText(model!, 'vi');
    const enText = formatCoachingScorecardText(model!, 'en');
    const viPrompt = buildVyCoachingPrompt(model!, 'vi');
    const enPrompt = buildVyCoachingPrompt(model!, 'en');

    for (const text of [viText, enText, viPrompt, enPrompt]) {
      expect(text).not.toContain(MEETING_ID);
      expect(text).not.toContain(DEAL_ID);
      expect(text).not.toContain(USER_ID);
      expect(text).not.toContain('urn:uuid');
      expect(text).not.toContain('\u202E');
      expect(text).not.toContain('\u0007');
      expect(text).not.toContain('\u2014');
    }

    expect(viText).toContain('Bảng điểm huấn luyện bán hàng');
    expect(viText).toContain('không phải đánh giá nhân sự');
    expect(enText).toContain('Sales Call Scorecard');
    expect(enText).toContain('not an employee performance rating');
    expect(viPrompt).toContain('Nhờ Vy');
    expect(enPrompt).toContain('scorecard');

    // Verify zero em dashes in all static VI/EN copy map strings.
    const allCopyValues = [
      ...Object.values(SCORECARD_COPY.vi),
      ...Object.values(SCORECARD_COPY.vi.checklistItems),
      ...Object.values(SCORECARD_COPY.vi.copyLabels),
      ...Object.values(SCORECARD_COPY.en),
      ...Object.values(SCORECARD_COPY.en.checklistItems),
      ...Object.values(SCORECARD_COPY.en.copyLabels),
    ].filter((v): v is string => typeof v === 'string');
    for (const val of allCopyValues) {
      expect(val).not.toContain('\u2014');
    }
    expect(formatScorecardClock(125)).toBe('2:05');
    expect(formatScorecardClock(3665)).toBe('1:01:05');
  });
});
