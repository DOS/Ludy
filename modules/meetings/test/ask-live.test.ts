// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Live Ask Vy contract refinement, deterministic UUIDs, scratchpad timestamp parsing,
// and live line selection/fallback (#12364).
import { describe, expect, it } from 'vitest';
import { ASK_LINES_MAX, zAskInput, zAskMeetingLinesInput, zId, type MeetingSearchHit } from '@ludy/kernel-contract';
import {
  LIVE_ASK_SPEAKER_BRIEF,
  LIVE_ASK_SPEAKER_LIVE,
  LIVE_ASK_SPEAKER_NOTE,
  buildLiveLineHits,
  deterministicLiveUuid,
  isBroadLiveQuestion,
  parseLeadingTimestampSeconds,
  parseLiveNoteLines,
  selectLiveAskLines,
} from '../src/ask.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012364';
const PARTY_ID = '00000000-0000-4000-8000-000000012365';

function makeHit(
  kind: 'live' | 'note' | 'brief',
  index: number,
  text: string,
  startSeconds = index * 10,
): MeetingSearchHit {
  const speakerLabel =
    kind === 'live' ? LIVE_ASK_SPEAKER_LIVE : kind === 'note' ? LIVE_ASK_SPEAKER_NOTE : LIVE_ASK_SPEAKER_BRIEF;
  return {
    meetingId: MEETING_ID,
    meetingTitle: 'Họp chốt báo giá',
    heldAt: '2026-12-24T03:00:00.000Z',
    segmentId: deterministicLiveUuid(`test:${kind}:${index}:${text}`),
    startSeconds,
    speakerLabel,
    text,
    stage: 'draft',
  };
}

describe('live ask contract schema refinement (#12364)', () => {
  it('accepts live: true when scoped to a single meetingId without target or window', () => {
    const valid = { question: 'Khách vừa chốt mức giá nào?', meetingId: MEETING_ID, live: true as const };
    expect(zAskInput.safeParse(valid).success).toBe(true);
    expect(zAskMeetingLinesInput.safeParse(valid).success).toBe(true);
  });

  it('rejects live: true without meetingId, or combined with target or window, and rejects live: false', () => {
    const missingMeeting = { question: 'Tóm tắt cuộc họp giúp tôi', live: true };
    const withTarget = {
      question: 'Tóm tắt cuộc họp giúp tôi',
      meetingId: MEETING_ID,
      target: { kind: 'party', targetId: PARTY_ID },
      live: true,
    };
    const withWindow = {
      question: 'Tóm tắt cuộc họp giúp tôi',
      meetingId: MEETING_ID,
      window: 'days30',
      live: true,
    };
    const liveFalse = {
      question: 'Tóm tắt cuộc họp giúp tôi',
      meetingId: MEETING_ID,
      live: false,
    };

    for (const schema of [zAskInput, zAskMeetingLinesInput]) {
      expect(schema.safeParse(missingMeeting).success).toBe(false);
      expect(schema.safeParse(withTarget).success).toBe(false);
      const windowResult = schema.safeParse(withWindow);
      expect(windowResult.success).toBe(false);
      if (!windowResult.success) {
        expect(windowResult.error.issues.some((issue) => issue.path.includes('window'))).toBe(true);
      }
      expect(schema.safeParse(liveFalse).success).toBe(false);
    }
  });
});

describe('deterministicLiveUuid and scratchpad line parsing (#12364)', () => {
  it('produces deterministic, distinct RFC 4122 UUIDs passing zId validation', () => {
    const first = deterministicLiveUuid('ludy:live-ask:note:m1:0:hello');
    const repeat = deterministicLiveUuid('ludy:live-ask:note:m1:0:hello');
    const other = deterministicLiveUuid('ludy:live-ask:note:m1:1:hello');

    expect(first).toBe(repeat);
    expect(first).not.toBe(other);
    expect(zId.safeParse(first).success).toBe(true);
    expect(zId.safeParse(other).success).toBe(true);
  });

  it('parses [mm:ss] and [h:mm:ss] leading timestamps and falls back to 0 on invalid clocks', () => {
    expect(parseLeadingTimestampSeconds('[01:05] [Giá/Chốt] Chiết khấu 8%')).toBe(65);
    expect(parseLeadingTimestampSeconds('[1:02:05] [Quyết định] Chốt lịch ký')).toBe(3725);
    expect(parseLeadingTimestampSeconds('[00:00] Mở đầu')).toBe(0);
    expect(parseLeadingTimestampSeconds('[01:60] giây sai')).toBe(0);
    expect(parseLeadingTimestampSeconds('[1:60:05] phút sai')).toBe(0);
    expect(parseLeadingTimestampSeconds('Không có mốc thời gian')).toBe(0);
  });

  it('splits scratchpad notes into timestamped draft MeetingSearchHits and skips blank lines', () => {
    const body = '\n[00:45] [Quan trọng] Khách cần triển khai trước Tết\n   \n[02:10] [Giá/Chốt] Giảm 5% năm đầu\nGhi chú thường';
    const hits = parseLiveNoteLines(body, {
      meetingId: MEETING_ID,
      meetingTitle: 'Họp chốt giá',
      heldAt: '2026-12-24T03:00:00.000Z',
    });

    expect(hits).toHaveLength(3);
    expect(hits.map((h) => h.startSeconds)).toEqual([45, 130, 0]);
    expect(hits.every((h) => h.speakerLabel === LIVE_ASK_SPEAKER_NOTE && h.stage === 'draft')).toBe(true);
    expect(hits.every((h) => zId.safeParse(h.segmentId).success)).toBe(true);
    expect(parseLiveNoteLines('   \n  ', { meetingId: MEETING_ID, meetingTitle: 'T', heldAt: '' })).toEqual([]);
  });

  it('chunks long single-paragraph scratchpad notes to <= 500 chars while preserving timestamp and tail keywords', () => {
    const filler = Array.from({ length: 120 }, (_, i) => `noidung${i}`).join(' ');
    const longParagraph = `[02:10] [Giá/Chốt] ${filler} chietkhau12phantram`;
    expect(longParagraph.length).toBeGreaterThan(1000);

    const hits = parseLiveNoteLines(longParagraph, {
      meetingId: MEETING_ID,
      meetingTitle: 'Họp chốt giá',
      heldAt: '2026-12-24T03:00:00.000Z',
    });

    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect(hits.every((h) => h.text.length <= 500)).toBe(true);
    expect(hits.every((h) => h.startSeconds === 130)).toBe(true);
    expect(new Set(hits.map((h) => h.segmentId)).size).toBe(hits.length);
    expect(hits.every((h) => zId.safeParse(h.segmentId).success)).toBe(true);
    expect(hits.some((h) => h.text.includes('chietkhau12phantram'))).toBe(true);

    // Tail keyword survives selection in its own compact chunk instead of getting truncated past 600 chars.
    const matched = selectLiveAskLines({ notes: hits, live: [], brief: [] }, ['chietkhau12phantram']);
    expect(matched).toHaveLength(1);
    expect(matched[0]!.text).toContain('chietkhau12phantram');
    expect(matched[0]!.text.length).toBeLessThanOrEqual(500);
  });
});

describe('buildLiveLineHits (#12378)', () => {
  const meta = {
    meetingId: MEETING_ID,
    meetingTitle: 'Họp chốt giá',
    heldAt: '2026-12-24T03:00:00.000Z',
  };

  it('keeps short live_line rows as single hits with original row id and skips blank rows', () => {
    const shortId = '00000000-0000-4000-8000-000000012378';
    const hits = buildLiveLineHits(
      [
        { id: '00000000-0000-4000-8000-000000012377', start_seconds: 5, text: '   ' },
        { id: shortId, start_seconds: 95, text: '  Khách đồng ý gói năm  ' },
      ],
      meta,
    );

    expect(hits).toHaveLength(1);
    expect(hits[0]).toEqual({
      meetingId: MEETING_ID,
      meetingTitle: 'Họp chốt giá',
      heldAt: '2026-12-24T03:00:00.000Z',
      segmentId: shortId,
      startSeconds: 95,
      speakerLabel: LIVE_ASK_SPEAKER_LIVE,
      text: 'Khách đồng ý gói năm',
      stage: 'draft',
    });
  });

  it('chunks long live_line rows (>500 chars) on word boundaries and preserves tail keywords', () => {
    const rowId = '00000000-0000-4000-8000-000000012379';
    const filler = Array.from({ length: 120 }, (_, i) => `noidung${i}`).join(' ');
    const longText = `${filler} dieukhoanbaomat99`;
    expect(longText.length).toBeGreaterThan(1000);

    const hits = buildLiveLineHits([{ id: rowId, start_seconds: 95, text: longText }], meta);
    const repeat = buildLiveLineHits([{ id: rowId, start_seconds: 95, text: longText }], meta);

    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect(hits).toEqual(repeat);
    expect(hits.every((h) => h.text.length <= 500)).toBe(true);
    expect(hits.every((h) => h.startSeconds === 95)).toBe(true);
    expect(hits.every((h) => h.speakerLabel === LIVE_ASK_SPEAKER_LIVE && h.stage === 'draft')).toBe(true);
    expect(hits.every((h) => h.meetingId === MEETING_ID && h.meetingTitle === meta.meetingTitle && h.heldAt === meta.heldAt)).toBe(true);
    expect(hits.every((h) => zId.safeParse(h.segmentId).success && h.segmentId !== rowId)).toBe(true);
    expect(new Set(hits.map((h) => h.segmentId)).size).toBe(hits.length);
    // Chunks stay in original chronological order.
    expect(hits.map((h) => h.text).join(' ')).toBe(longText);

    const matched = selectLiveAskLines({ notes: [], live: hits, brief: [] }, ['dieukhoanbaomat99']);
    expect(matched).toHaveLength(1);
    expect(matched[0]!.text).toContain('dieukhoanbaomat99');
    expect(matched[0]!.text.length).toBeLessThanOrEqual(500);
  });

  it('preserves chunk order through selectLiveAskLines for fallback, keyword, and broad queries', () => {
    const rowId = '00000000-0000-4000-8000-000000012380';
    const filler = Array.from({ length: 120 }, (_, i) => `noidung${i}`).join(' ');
    const longText = `${filler} ketthuc99`;
    const hits = buildLiveLineHits([{ id: rowId, start_seconds: 95, text: longText }], meta);
    expect(hits.length).toBeGreaterThanOrEqual(3);

    const fallbackSelected = selectLiveAskLines({ notes: [], live: hits, brief: [] }, []);
    expect(fallbackSelected.map((h) => h.text).join(' ')).toBe(longText);

    const keywordSelected = selectLiveAskLines({ notes: [], live: hits, brief: [] }, ['noidung']);
    expect(keywordSelected.map((h) => h.text).join(' ')).toBe(longText);

    const broadSelected = selectLiveAskLines({ notes: [], live: hits, brief: [] }, ['noidung'], { broad: true });
    expect(broadSelected.map((h) => h.text).join(' ')).toBe(longText);

    // Non-broad keyword query mixing brief hits (startSeconds: 0) with an untimestamped multi-chunk note (startSeconds: 0)
    // stays strictly ordered (transitive comparator) with note chunks preserved in sequence.
    const noteChunks = parseLiveNoteLines(longText, meta);
    expect(noteChunks.length).toBeGreaterThanOrEqual(3);
    const briefHits = [makeHit('brief', 1, 'Thông tin noidung trước họp', 0)];
    const mixedSelected = selectLiveAskLines({ notes: noteChunks, live: [], brief: briefHits }, ['noidung']);
    expect(mixedSelected[0]!.speakerLabel).toBe(LIVE_ASK_SPEAKER_BRIEF);
    expect(mixedSelected.slice(1).map((h) => h.text).join(' ')).toBe(longText);
  });

  it('caps expanded live_line chunks at 4000 while keeping the newest rows and tail chunks in order', () => {
    // Each row exceeds 1,200 chars -> 3 chunks per row -> 1,500 * 3 = 4,500 chunks > 4,000 cap.
    const filler = Array.from({ length: 120 }, (_, i) => `noidung${i}`).join(' ');
    const rows = Array.from({ length: 1500 }, (_, i) => ({
      id: deterministicLiveUuid(`live-cap:${i}`),
      start_seconds: i,
      text: `${filler} moc${i}`,
    }));

    const hits = buildLiveLineHits(rows, meta);
    expect(hits).toHaveLength(4000);
    expect(hits[hits.length - 1]!.text).toContain('moc1499');
    expect(hits[hits.length - 1]!.startSeconds).toBe(1499);
    expect(hits[0]!.startSeconds).toBeLessThanOrEqual(hits[hits.length - 1]!.startSeconds);
  });
});

describe('selectLiveAskLines (#12364)', () => {
  it('returns empty array when all three sources are empty', () => {
    expect(selectLiveAskLines({ notes: [], live: [], brief: [] }, ['báo', 'giá'])).toEqual([]);
  });

  it('ranks keyword-matching lines via pickLines across notes, live lines, and pre-meeting brief', () => {
    const notes = [makeHit('note', 1, '[01:05] [Giá/Chốt] Khách chốt chiết khấu 8%', 65)];
    const live = [
      makeHit('live', 1, 'Chào buổi sáng mọi người', 5),
      makeHit('live', 2, 'Bên em đề xuất chiết khấu 8% kèm thanh toán hai đợt', 90),
    ];
    const brief = [makeHit('brief', 1, 'Đợt trước khách hỏi về chiết khấu gói năm', 0)];

    const picked = selectLiveAskLines({ notes, live, brief }, ['chiết', 'khấu']);
    expect(picked.map((h) => h.speakerLabel)).toEqual([
      LIVE_ASK_SPEAKER_BRIEF,
      LIVE_ASK_SPEAKER_NOTE,
      LIVE_ASK_SPEAKER_LIVE,
    ]);
    expect(picked.some((h) => h.text.includes('Chào buổi sáng'))).toBe(false);
  });

  it('falls back gracefully on broad mid-call prompts with 0 keyword hits or empty words and caps at ASK_LINES_MAX', () => {
    const notes = Array.from({ length: 20 }, (_, i) => makeHit('note', i + 1, `[00:${String(i).padStart(2, '0')}] [Việc cần làm] Mục ghi chú ${i + 1}`, i));
    const live = Array.from({ length: 30 }, (_, i) => makeHit('live', i + 1, `Lời thoại trực tiếp số ${i + 1}`, 100 + i * 5));
    const brief = Array.from({ length: 12 }, (_, i) => makeHit('brief', i + 1, `Thông tin trước họp số ${i + 1}`, 0));

    // Broad slash prompt whose words match nothing in the lines still yields balanced grounded context.
    const fallbackOnZeroHits = selectLiveAskLines({ notes, live, brief }, ['tomtat', 'nhanh'], { broad: true });
    expect(fallbackOnZeroHits).toHaveLength(ASK_LINES_MAX);
    expect(fallbackOnZeroHits.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_NOTE)).toHaveLength(16);
    expect(fallbackOnZeroHits.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF)).toHaveLength(8);
    expect(fallbackOnZeroHits.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_LIVE)).toHaveLength(16);
    // Latest notes and latest live lines are preserved when capping.
    expect(fallbackOnZeroHits.some((h) => h.text.includes('Mục ghi chú 20'))).toBe(true);
    expect(fallbackOnZeroHits.some((h) => h.text.includes('Lời thoại trực tiếp số 30'))).toBe(true);

    // Specific non-broad question with 0 keyword hits returns [] instead of showing unrelated lines as matches.
    expect(selectLiveAskLines({ notes, live, brief }, ['khongtontai'])).toEqual([]);

    // Empty words behaves identically to broad prompt fallback.
    const fallbackOnEmptyWords = selectLiveAskLines({ notes, live, brief }, []);
    expect(fallbackOnEmptyWords).toHaveLength(ASK_LINES_MAX);
  });

  it('detects broad mid-call prompts and backfills notes/live/brief even when one keyword collides', () => {
    expect(isBroadLiveQuestion('Tóm tắt ngắn gọn những ý chính và quyết định quan trọng từ đầu cuộc họp đến giờ.')).toBe(true);
    expect(isBroadLiveQuestion('Liệt kê các việc cần làm, người phụ trách và hạn chót được nhắc tới trong cuộc họp đến lúc này.')).toBe(true);
    expect(isBroadLiveQuestion('What commitments, pricing, discounts, or terms have been mentioned so far in this meeting?')).toBe(true);
    expect(isBroadLiveQuestion('Based on the live discussion and pre-meeting context, what points should I clarify or respond to next?')).toBe(true);
    expect(isBroadLiveQuestion('Khách An Tâm đề nghị chiết khấu bao nhiêu?')).toBe(false);

    const notes = [
      makeHit('note', 1, '[00:30] [Quan trọng] Giữ giá 120 triệu', 30),
      makeHit('note', 2, '[01:05] [Giá/Chốt] Ký hợp đồng trong tháng', 65),
    ];
    const live = [makeHit('live', 1, 'Bên em đề xuất triển khai trước Tết', 90)];
    const brief = [makeHit('brief', 1, 'Buổi trước chốt thử nghiệm 30 ngày', 0)];

    // Even when 'hop' matches only 1 line, broad: true keeps the match AND backfills notes, live, and brief.
    const picked = selectLiveAskLines({ notes, live, brief }, ['tom', 'tat', 'hop'], { broad: true });
    expect(picked).toHaveLength(4);
    expect(picked.some((h) => h.text.includes('120 triệu'))).toBe(true);
    expect(picked.some((h) => h.text.includes('triển khai trước Tết'))).toBe(true);
    expect(picked.some((h) => h.text.includes('thử nghiệm 30 ngày'))).toBe(true);

    // Long call (>40 matching live lines): broad prompt caps keyword picks and preserves newest live line, notes, and brief.
    const manyMatchingLive = Array.from({ length: 50 }, (_, i) =>
      makeHit('live', i + 1, `Nội dung đúng điểm trao đổi số ${i + 1}`, 100 + i * 10),
    );
    const longCallPicked = selectLiveAskLines(
      {
        notes: [makeHit('note', 1, '[05:00] [Giá/Chốt] Chốt mức 95 triệu', 300)],
        live: manyMatchingLive,
        brief: [makeHit('brief', 1, 'Khách ưu tiên thanh toán theo quý', 0)],
      },
      ['dung', 'diem', 'trao'],
      { broad: true },
    );
    expect(longCallPicked).toHaveLength(ASK_LINES_MAX);
    expect(longCallPicked.some((h) => h.text.includes('trao đổi số 50'))).toBe(true);
    expect(longCallPicked.some((h) => h.text.includes('Chốt mức 95 triệu'))).toBe(true);
    expect(longCallPicked.some((h) => h.text.includes('thanh toán theo quý'))).toBe(true);

    // Non-broad keyword query on >40 matching live lines breaks rank ties in favor of the newest lines.
    const focusedLongCall = selectLiveAskLines({ notes: [], live: manyMatchingLive, brief: [] }, ['dung']);
    expect(focusedLongCall).toHaveLength(ASK_LINES_MAX);
    expect(focusedLongCall.some((h) => h.text.includes('trao đổi số 50'))).toBe(true);
    expect(focusedLongCall.some((h) => h.text.endsWith('trao đổi số 1'))).toBe(false);
  });

  it('redistributes unused quotas when liveNotes is off (notes + brief only)', () => {
    const notes = Array.from({ length: 22 }, (_, i) => makeHit('note', i + 1, `[01:${String(i).padStart(2, '0')}] Ghi chú ${i + 1}`, 60 + i));
    const brief = Array.from({ length: 10 }, (_, i) => makeHit('brief', i + 1, `Trước họp ${i + 1}`, 0));

    const picked = selectLiveAskLines({ notes, live: [], brief }, []);
    expect(picked).toHaveLength(32);
    expect(picked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_NOTE)).toHaveLength(22);
    expect(picked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF)).toHaveLength(10);
  });

  it('preserves live transcript quota on broad prompts even when all 16 keyword matches come from heavy notes + brief', () => {
    const notes = Array.from({ length: 35 }, (_, i) =>
      makeHit('note', i + 1, `[00:${String(i).padStart(2, '0')}] [Việc cần làm] Báo giá mục số ${i + 1}`, i),
    );
    const brief = Array.from({ length: 10 }, (_, i) => makeHit('brief', i + 1, `Tóm tắt trước họp số ${i + 1}`, 0));
    const live = Array.from({ length: 12 }, (_, i) => makeHit('live', i + 1, `Lời thoại mới nhất số ${i + 1}`, 200 + i * 5));

    const picked = selectLiveAskLines({ notes, live, brief }, ['báo', 'giá'], { broad: true });
    expect(picked).toHaveLength(ASK_LINES_MAX);
    const liveCount = picked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_LIVE).length;
    const briefCount = picked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF).length;
    expect(liveCount).toBe(12);
    expect(briefCount).toBe(8);
    expect(picked.some((h) => h.text.includes('Lời thoại mới nhất số 12'))).toBe(true);
  });
});
