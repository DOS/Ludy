// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for professional A4 PDF meeting minutes print model & HTML builder (#12392):
// Vietnamese diacritics preservation (NFC, no WinAnsi folding), bilingual VI/EN support, AI-off rendering,
// draft watermark & strict ADR-0047 draft/taint gating, Highlights/Clips Index from published segments only,
// XSS/BiDi/control char escaping, zero raw emails/UUIDs/media URLs/tickets, strict CSP, and filename hygiene.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  sectionsToText,
  type ActionItemView,
  type Highlight,
  type MeetingResults,
  type MinutesVersion,
} from '@ludy/kernel-contract';
import {
  MEETING_MINUTES_PRINT_COPY,
  buildMeetingMinutesHighlightsIndex,
  buildMeetingMinutesPrintHtml,
  buildMeetingMinutesPrintModel,
  meetingMinutesPdfFilename,
  openPrintableMeetingMinutes,
  sameOriginStylesheetHrefs,
  type BuildMeetingMinutesPrintInput,
  type MeetingMinutesPrintMeetingInput,
  type MeetingMinutesPrintMember,
  type PrintTranscriptSegmentLike,
} from '../src/lib/meeting-minutes-print.ts';

const REC_ID = '11111111-1111-4111-8111-111111111111';
const LAN_ID = '22222222-2222-4222-8222-222222222222';
const NO_NAME_ID = '33333333-3333-4333-8333-333333333333';
const EMAIL_AS_NAME_ID = '44444444-4444-4444-8444-444444444444';
const MEETING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const MEMBERS: MeetingMinutesPrintMember[] = [
  { userId: REC_ID, displayName: 'Đặng Quốc Bảo', email: 'bao.secret@example.test' },
  { userId: LAN_ID, displayName: 'Nguyễn Minh Ánh', email: 'anh.private@example.test' },
  { userId: NO_NAME_ID, displayName: null, email: 'hidden.member@example.test' },
  { userId: EMAIL_AS_NAME_ID, displayName: 'leak@example.test', email: 'leak@example.test' },
];

function makeMeeting(overrides: Partial<MeetingMinutesPrintMeetingInput> = {}): MeetingMinutesPrintMeetingInput {
  return {
    id: MEETING_ID,
    title: 'Họp phê duyệt kế hoạch quý IV và nghiệm thu sản phẩm',
    startedAt: '2026-11-14T07:00:00.000Z', // 14:00 Asia/Ho_Chi_Minh
    createdAt: '2026-11-14T06:58:00.000Z',
    endedAt: '2026-11-14T08:30:00.000Z', // 15:30 Asia/Ho_Chi_Minh (90 min)
    lengthSeconds: 5400,
    place: 'Phòng họp tầng 5, Quận 1, TP. Hồ Chí Minh',
    visibility: 'attendees',
    recorderUserId: REC_ID,
    readers: [LAN_ID, NO_NAME_ID, EMAIL_AS_NAME_ID],
    summaryTemplate: 'briefing',
    minutesTemplate: null,
    isRecorder: true,
    language: 'vi',
    ...overrides,
  };
}

function makeAction(overrides: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'item-1',
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá chính thức cho đối tác',
    who: 'Ánh phụ trách',
    whoUserId: LAN_ID,
    when: 'thứ Sáu',
    whenDate: '2026-11-20',
    transcriptSeconds: 45,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

function makeResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: null,
    published: {
      id: 'res-pub-1',
      feature: 'manual',
      stage: 'published',
      summary: sectionsToText('briefing', [
        { key: 'progress', text: 'Đã hoàn thành 100% hạng mục kiểm thử tiếng Việt.' },
        { key: 'plan', text: 'Triển khai bản phát hành chính thức vào thứ Hai.' },
      ]),
      decisions: ['Phê duyệt ngân sách quý IV', 'Thống nhất lịch nghiệm thu'],
      tainted: false,
    },
    items: [makeAction()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeInput(overrides: Partial<BuildMeetingMinutesPrintInput> = {}): BuildMeetingMinutesPrintInput {
  return {
    meeting: makeMeeting(),
    results: makeResults(),
    orgName: 'Công ty TNHH Công nghệ Ánh Dương',
    members: MEMBERS,
    locale: 'vi',
    sectionTitleOf: (key) => (key === 'progress' ? 'Tiến độ kỳ trước' : key === 'plan' ? 'Kế hoạch kỳ tới' : key),
    ...overrides,
  };
}

describe('meeting-minutes-print model & HTML builder (#12392)', () => {
  it('preserves full Vietnamese NFC diacritics, Vietnam time (Asia/Ho_Chi_Minh), duration, decisions, and actions with AI off', () => {
    const model = buildMeetingMinutesPrintModel(makeInput());
    expect(model.isPublished).toBe(true);
    expect(model.showDraftWatermark).toBe(false);
    expect(model.canRenderBody).toBe(true);
    expect(model.orgName).toBe('Công ty TNHH Công nghệ Ánh Dương');
    expect(model.documentTitle).toBe('BIÊN BẢN CUỘC HỌP');
    expect(model.dateTimeLabel).toBe('Từ 14:00 đến 15:30, ngày 14 tháng 11 năm 2026');
    expect(model.durationLabel).toBe('1 giờ 30 phút');
    expect(model.place).toBe('Phòng họp tầng 5, Quận 1, TP. Hồ Chí Minh');
    expect(model.visibilityLabel).toBe('Người tham dự');
    expect(model.sections).toHaveLength(2);
    expect(model.sections[0]?.title).toBe('Tiến độ kỳ trước');
    expect(model.sections[0]?.text).toContain('kiểm thử tiếng Việt');
    expect(model.decisions.map((d) => d.text)).toEqual([
      'Phê duyệt ngân sách quý IV',
      'Thống nhất lịch nghiệm thu',
    ]);
    expect(model.actions).toEqual([
      {
        title: 'Gửi báo giá chính thức cho đối tác',
        owner: 'Nguyễn Minh Ánh',
        due: '20/11/2026',
      },
    ]);

    const html = buildMeetingMinutesPrintHtml(model);
    expect(html).toContain('lang="vi"');
    expect(html).toContain('Công ty TNHH Công nghệ Ánh Dương');
    expect(html).toContain('BIÊN BẢN CUỘC HỌP');
    expect(html).toContain('Đặng Quốc Bảo (Người ghi biên bản)');
    expect(html).toContain('Nguyễn Minh Ánh');
    expect(html).toContain('Phê duyệt ngân sách quý IV');
    expect(html).toContain('Gửi báo giá chính thức cho đối tác');
    expect(html).toContain('20/11/2026');
    expect(html).toContain('NGƯỜI GHI BIÊN BẢN');
    expect(html).toContain('CHỦ TRÌ CUỘC HỌP');
    expect(html).toContain('Biên bản cuộc họp Ludy');
    expect(html).not.toContain('data-testid="minutes-pdf-draft-watermark"');
  });

  it('never leaks raw emails, raw user IDs/UUIDs, unauthenticated media URLs, or media tickets', () => {
    const model = buildMeetingMinutesPrintModel(
      makeInput({
        results: makeResults({
          items: [
            makeAction({ id: 'i1', whoUserId: NO_NAME_ID, who: 'hidden.member@example.test' }),
            makeAction({ id: 'i2', whoUserId: EMAIL_AS_NAME_ID, who: 'leak@example.test' }),
            makeAction({ id: 'i3', whoUserId: null, who: 'someone@example.test' }),
          ],
        }),
      }),
    );

    // Participants show display names only; missing or email-like displayName falls back to generic label.
    expect(model.participants).toEqual([
      { name: 'Đặng Quốc Bảo', isRecorder: true },
      { name: 'Nguyễn Minh Ánh', isRecorder: false },
      { name: 'Thành viên', isRecorder: false },
      { name: 'Thành viên', isRecorder: false },
    ]);

    const html = buildMeetingMinutesPrintHtml(model);
    expect(html).not.toContain('bao.secret@example.test');
    expect(html).not.toContain('anh.private@example.test');
    expect(html).not.toContain('hidden.member@example.test');
    expect(html).not.toContain('leak@example.test');
    expect(html).not.toContain('someone@example.test');
    expect(html).not.toContain(REC_ID);
    expect(html).not.toContain(LAN_ID);
    expect(html).not.toContain(NO_NAME_ID);
    expect(html).not.toContain(EMAIL_AS_NAME_ID);
    expect(html).not.toContain('/api/meetings/');
    expect(html).not.toContain('ticket=');
    expect(html).not.toContain('<audio');
    expect(html).not.toContain('<video');
  });

  it('supports English locale and translated / bilingual minutes versions', () => {
    const translatedVersion: MinutesVersion = {
      language: 'en',
      publishedAt: '2026-11-14T09:00:00.000Z',
      segments: [
        { key: 'summary', text: 'Completed 100% Vietnamese verification and scheduled Monday release.' },
        { key: 'decision:0', text: 'Approved Q4 budget' },
        { key: 'item:item-1', text: 'Send formal quotation to partner' },
      ],
    };

    const bilingual = buildMeetingMinutesPrintModel(
      makeInput({
        locale: 'en',
        translatedVersion,
        displayMode: 'bilingual',
      }),
    );
    expect(bilingual.documentTitle).toBe('MEETING MINUTES');
    expect(bilingual.durationLabel).toBe('1h 30m');
    expect(bilingual.translatedSections[0]?.text).toContain('Completed 100% Vietnamese verification');
    expect(bilingual.decisions[0]).toEqual({
      text: 'Phê duyệt ngân sách quý IV',
      translatedText: 'Approved Q4 budget',
    });
    expect(bilingual.actions[0]).toEqual({
      title: 'Gửi báo giá chính thức cho đối tác',
      translatedTitle: 'Send formal quotation to partner',
      owner: 'Nguyễn Minh Ánh',
      due: '20/11/2026',
    });

    const translatedOnly = buildMeetingMinutesPrintModel(
      makeInput({
        locale: 'en',
        translatedVersion,
        displayMode: 'translated',
      }),
    );
    expect(translatedOnly.sections[0]?.text).toContain('Completed 100% Vietnamese verification');
    expect(translatedOnly.actions[0]?.title).toBe('Send formal quotation to partner');

    // Bilingual mode omits translatedSections when translatedVersion has no summary segment (never duplicates original).
    const bilingualNoSummary = buildMeetingMinutesPrintModel(
      makeInput({
        locale: 'en',
        translatedVersion: {
          language: 'en',
          publishedAt: '2026-11-14T09:00:00.000Z',
          segments: [{ key: 'decision:0', text: 'Approved Q4 budget' }],
        },
        displayMode: 'bilingual',
      }),
    );
    expect(bilingualNoSummary.translatedSections).toEqual([]);
    expect(bilingualNoSummary.decisions[0]?.translatedText).toBe('Approved Q4 budget');
  });

  it('gates unpublished drafts strictly: non-recorders never see drafts, tainted/unread drafts are withheld, clean recorder drafts show DRAFT watermark', () => {
    const draftSummary = 'Nội dung nháp bí mật chưa công bố';
    const draftDecision = 'Quyết định nháp nội bộ';
    const draftItem = makeAction({ stage: 'draft', title: 'Công việc nháp riêng tư', tainted: false });

    // 1. Non-recorder on unpublished meeting: NEVER sees draft content.
    const nonRecorder = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: false }),
        results: makeResults({
          isRecorder: false,
          published: null,
          draft: { id: 'd1', feature: 'manual', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: false },
          items: [draftItem],
        }),
      }),
    );
    expect(nonRecorder.isPublished).toBe(false);
    expect(nonRecorder.showDraftWatermark).toBe(true);
    expect(nonRecorder.canRenderBody).toBe(false);
    expect(nonRecorder.draftBlockedReason).toBe('unpublished');
    const nonRecorderHtml = buildMeetingMinutesPrintHtml(nonRecorder);
    expect(nonRecorderHtml).toContain('BẢN NHÁP');
    expect(nonRecorderHtml).not.toContain(draftSummary);
    expect(nonRecorderHtml).not.toContain(draftDecision);
    expect(nonRecorderHtml).not.toContain('Công việc nháp riêng tư');

    // 2. Recorder with AI-tainted draft: withheld until reviewed.
    const taintedRecorder = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: true }),
        results: makeResults({
          isRecorder: true,
          published: null,
          draft: { id: 'd2', feature: 'meetings.summary', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: true },
          items: [draftItem],
        }),
      }),
    );
    expect(taintedRecorder.showDraftWatermark).toBe(true);
    expect(taintedRecorder.canRenderBody).toBe(false);
    expect(taintedRecorder.draftBlockedReason).toBe('tainted_or_unread');
    const taintedHtml = buildMeetingMinutesPrintHtml(taintedRecorder);
    expect(taintedHtml).toContain(MEETING_MINUTES_PRINT_COPY.vi.taintedDraftNotice);
    expect(taintedHtml).not.toContain(draftSummary);

    // 3. Recorder with unread (or negative/invalid) transcript lines: withheld until read.
    const unreadRecorder = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: true }),
        results: makeResults({
          isRecorder: true,
          published: null,
          draft: { id: 'd3', feature: 'manual', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: false },
          items: [draftItem],
          transcriptUnread: 3,
        }),
      }),
    );
    expect(unreadRecorder.canRenderBody).toBe(false);
    expect(unreadRecorder.draftBlockedReason).toBe('tainted_or_unread');

    const negativeUnreadRecorder = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: true }),
        results: makeResults({
          isRecorder: true,
          published: null,
          draft: { id: 'd3b', feature: 'manual', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: false },
          items: [draftItem],
          transcriptUnread: -1,
        }),
      }),
    );
    expect(negativeUnreadRecorder.canRenderBody).toBe(false);
    expect(negativeUnreadRecorder.draftBlockedReason).toBe('tainted_or_unread');

    // 3b. Unpublished meeting never leaks highlights index even if published transcript segments exist.
    const unpublishedWithHighlights = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: false }),
        results: makeResults({ isRecorder: false, published: null, items: [] }),
        highlights: [{ id: 'hl-gated', startSeconds: 10, endSeconds: 20, mine: false, markedBy: 'Nguyễn Minh Ánh' }],
        transcriptSegments: [
          { id: 'seg-pub', startSeconds: 10, endSeconds: 20, speakerLabel: 'Đặng Quốc Bảo', text: 'Trích đoạn', stage: 'published' },
        ],
        includeHighlights: true,
      }),
    );
    expect(unpublishedWithHighlights.highlightsIndex).toEqual([]);

    // 4. Recorder with reviewed / AI-off manual draft: rendered WITH Draft watermark.
    const cleanRecorderDraft = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: true }),
        results: makeResults({
          isRecorder: true,
          published: null,
          draft: { id: 'd4', feature: 'manual', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: false },
          items: [draftItem],
          transcriptUnread: 0,
        }),
      }),
    );
    expect(cleanRecorderDraft.showDraftWatermark).toBe(true);
    expect(cleanRecorderDraft.canRenderBody).toBe(true);
    expect(cleanRecorderDraft.sections[0]?.text).toBe(draftSummary);
    expect(cleanRecorderDraft.decisions[0]?.text).toBe(draftDecision);
    expect(cleanRecorderDraft.actions[0]?.title).toBe('Công việc nháp riêng tư');

    // 5. Published meeting with a newer draft: ONLY published content is shown; draft never leaks.
    const publishedPlusNewerDraft = buildMeetingMinutesPrintModel(
      makeInput({
        meeting: makeMeeting({ isRecorder: true }),
        results: makeResults({
          draft: { id: 'd5', feature: 'manual', stage: 'draft', summary: draftSummary, decisions: [draftDecision], tainted: false },
          items: [makeAction({ stage: 'published' }), draftItem],
        }),
      }),
    );
    expect(publishedPlusNewerDraft.isPublished).toBe(true);
    expect(publishedPlusNewerDraft.showDraftWatermark).toBe(false);
    const pubHtml = buildMeetingMinutesPrintHtml(publishedPlusNewerDraft);
    expect(pubHtml).not.toContain(draftSummary);
    expect(pubHtml).not.toContain('Công việc nháp riêng tư');
  });

  it('resolves Highlights/Clips Index from published transcript segments only, preserving redactions and chronological order', () => {
    const highlights: Highlight[] = [
      { id: 'hl-2', startSeconds: 125, endSeconds: 140, mine: false, markedBy: 'Nguyễn Minh Ánh' },
      { id: 'hl-1', startSeconds: 65, endSeconds: 65, mine: true, markedBy: null },
      { id: 'hl-draft-only', startSeconds: 200, endSeconds: 215, mine: true, markedBy: null },
      { id: 'hl-email-marker', startSeconds: 3665, endSeconds: 3670, mine: false, markedBy: 'secret@example.test' },
    ];
    const segments: PrintTranscriptSegmentLike[] = [
      {
        id: 'seg-1',
        startSeconds: 65,
        endSeconds: 78,
        speakerLabel: 'Đặng Quốc Bảo',
        text: 'Số điện thoại khách hàng là [đã ẩn] và ngân sách chốt 500 triệu.',
        stage: 'published',
      },
      {
        id: 'seg-2',
        startSeconds: 125,
        endSeconds: 142,
        speakerLabel: 'Nguyễn Minh Ánh',
        text: 'Thống nhất giao hàng trước ngày 25/11.',
        stage: 'published',
      },
      {
        id: 'seg-3-draft',
        startSeconds: 200,
        endSeconds: 215,
        speakerLabel: 'Người nói nháp',
        text: 'Nội dung bản chép nháp không được phép xuất.',
        stage: 'draft',
      },
      {
        id: 'seg-4',
        startSeconds: 3665,
        endSeconds: 3680,
        speakerLabel: 'admin@example.test',
        text: 'Chốt biên bản cuối giờ.',
        stage: 'published',
      },
    ];

    const index = buildMeetingMinutesHighlightsIndex(highlights, segments, 'vi', 'Đặng Quốc Bảo');
    expect(index).toHaveLength(3);
    expect(index[0]).toEqual({
      id: 'hl-1',
      timestampRange: '[01:05 - 01:18]',
      speaker: 'Đặng Quốc Bảo',
      excerpt: 'Số điện thoại khách hàng là [đã ẩn] và ngân sách chốt 500 triệu.',
      markedBy: 'Đặng Quốc Bảo',
    });
    expect(index[1]).toEqual({
      id: 'hl-2',
      timestampRange: '[02:05 - 02:22]',
      speaker: 'Nguyễn Minh Ánh',
      excerpt: 'Thống nhất giao hàng trước ngày 25/11.',
      markedBy: 'Nguyễn Minh Ánh',
    });
    // Email-like speaker and markedBy are scrubbed cleanly.
    expect(index[2]).toEqual({
      id: 'hl-email-marker',
      timestampRange: '[01:01:05 - 01:01:20]',
      speaker: '-',
      excerpt: 'Chốt biên bản cuối giờ.',
      markedBy: 'Thành viên',
    });

    // Without a known viewer displayName, exporter's own mark falls back to generic member label (never "Bạn"/"You").
    const indexNoViewer = buildMeetingMinutesHighlightsIndex(highlights, segments, 'vi');
    expect(indexNoViewer[0]?.markedBy).toBe('Thành viên');

    const model = buildMeetingMinutesPrintModel(
      makeInput({ highlights, transcriptSegments: segments, includeHighlights: true, viewerUserId: REC_ID }),
    );
    const html = buildMeetingMinutesPrintHtml(model);
    expect(html).toContain('IV. MỤC LỤC ĐOẠN NỔI BẬT');
    expect(html).toContain('[01:05 - 01:18]');
    expect(html).toContain('[đã ẩn]');
    expect(html).not.toContain('<td>Bạn</td>');
    expect(html).not.toContain('Nội dung bản chép nháp không được phép xuất.');
    expect(html).not.toContain('secret@example.test');
    expect(html).not.toContain('admin@example.test');

    const withoutHighlights = buildMeetingMinutesPrintModel(
      makeInput({ highlights, transcriptSegments: segments, includeHighlights: false }),
    );
    expect(withoutHighlights.highlightsIndex).toEqual([]);
  });

  it('escapes XSS payloads, strips BiDi/control characters, enforces strict CSP, and builds safe filenames', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const bidi = 'Họp \u202Eẩn\u2066 \u0000\u001B nội bộ';
    const model = buildMeetingMinutesPrintModel(
      makeInput({
        orgName: `Công ty ${xss}`,
        meeting: makeMeeting({ title: `${bidi} ${xss}`, place: `Phòng ${xss}` }),
        results: makeResults({
          published: {
            id: 'res-xss',
            feature: 'manual',
            stage: 'published',
            summary: `Tóm tắt ${xss} \u202E`,
            decisions: [`Quyết định ${xss}`],
            tainted: false,
          },
          items: [makeAction({ title: `Việc ${xss}` })],
        }),
      }),
    );

    const sameOriginLinks = sameOriginStylesheetHrefs(
      [
        'https://app.ludy.vn/assets/index.css',
        'https://evil.example/steal.css',
        'javascript:alert(1)',
        '/assets/print.css',
      ],
      'https://app.ludy.vn',
    );
    expect(sameOriginLinks).toEqual([
      'https://app.ludy.vn/assets/index.css',
      'https://app.ludy.vn/assets/print.css',
    ]);

    const strictTabHtml = buildMeetingMinutesPrintHtml(model, {
      stylesheetHrefs: sameOriginLinks,
      origin: 'https://app.ludy.vn',
      includeInlineFallbackStyle: false,
    });
    expect(strictTabHtml).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; font-src 'self'">`,
    );
    expect(strictTabHtml).toContain('<link rel="stylesheet" href="https://app.ludy.vn/assets/index.css">');
    expect(strictTabHtml).not.toContain('<style>');
    expect(strictTabHtml).not.toContain('<script');
    expect(strictTabHtml).not.toContain('<img ');
    expect(strictTabHtml).not.toMatch(/\sstyle="/i);
    expect(strictTabHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(strictTabHtml).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(strictTabHtml).toContain('Ctrl+P');
    expect(strictTabHtml).not.toContain('\u202E');
    expect(strictTabHtml).not.toContain('\u2066');
    expect(strictTabHtml).not.toContain('\u0000');
    expect(strictTabHtml).not.toContain('\u001B');

    // Fail-closed: omitting origin never emits external stylesheet links.
    const failClosedHtml = buildMeetingMinutesPrintHtml(model, {
      stylesheetHrefs: ['https://evil.example/steal.css', 'https://app.ludy.vn/assets/index.css'],
    });
    expect(failClosedHtml).not.toContain('<link rel="stylesheet"');
    expect(failClosedHtml).not.toContain('evil.example');

    expect(
      meetingMinutesPdfFilename({
        startedAt: '2026-11-14T18:30:00.000Z', // 01:30 next day in Vietnam
        createdAt: '2026-11-14T06:00:00.000Z',
        title: 'Họp định kỳ tuần 46 / kế hoạch',
        id: MEETING_ID,
      }),
    ).toBe('bien-ban-cuoc-hop-2026-11-15-hop-dinh-ky-tuan-46-ke-hoach.html');

    expect(
      meetingMinutesPdfFilename(
        { startedAt: 'bad-date', createdAt: 'bad-date', title: '../../../etc/passwd', id: MEETING_ID },
        'pdf',
      ),
    ).toBe('bien-ban-cuoc-hop-undated-etc-passwd.pdf');
  });

  it('opens a blob print tab with opener cleared and falls back to HTML download when popup is blocked', () => {
    const createObjectURL = vi.fn(() => 'blob:https://app.ludy.vn/test-minutes');
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    const fakeWin = { opener: { secret: true } as unknown, location: { replace: vi.fn() }, close: vi.fn() };
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const clickSpy = vi.fn();
    const createdAnchors: Array<{ href: string; download: string; rel: string; click: () => void; remove: () => void }> = [];

    try {
      (globalThis as unknown as { window: unknown }).window = {
        open: vi.fn(() => fakeWin),
      };
      (globalThis as unknown as { document: unknown }).document = {
        body: { appendChild: vi.fn(), removeChild: vi.fn() },
        createElement: () => {
          const anchor = {
            href: '',
            download: '',
            rel: '',
            style: { display: '' },
            click: clickSpy,
            remove: vi.fn(),
          };
          createdAnchors.push(anchor);
          return anchor;
        },
      };

      const opened = openPrintableMeetingMinutes('<html>tab</html>', 'minutes.html', '<html>dl</html>');
      expect(opened).toBe(true);
      expect(fakeWin.opener).toBeNull();
      expect(fakeWin.location.replace).toHaveBeenCalledWith('blob:https://app.ludy.vn/test-minutes');
      expect(clickSpy).not.toHaveBeenCalled();

      // Popup blocked fallback downloads HTML cleanly with rel="noopener".
      (globalThis as unknown as { window: { open: ReturnType<typeof vi.fn> } }).window.open = vi.fn(() => null);
      const openedWhenBlocked = openPrintableMeetingMinutes('<html>tab</html>', 'minutes.html', '<html>dl</html>');
      expect(openedWhenBlocked).toBe(false);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(createdAnchors[0]?.download).toBe('minutes.html');
      expect(createdAnchors[0]?.rel).toBe('noopener');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      if (origWindow === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = origWindow;
      }
      if (origDocument === undefined) {
        delete (globalThis as unknown as Record<string, unknown>).document;
      } else {
        (globalThis as unknown as { document: unknown }).document = origDocument;
      }
    }
  });

  it('ships A4 CSS with @page margins, repeating thead, break-inside: avoid, print-portal isolation, and zero em dashes', () => {
    const css = readFileSync(new URL('../src/styles/meeting-minutes-print.css', import.meta.url), 'utf8');
    expect(css).toContain('SPDX-License-Identifier: AGPL-3.0-only');
    expect(css).toContain('@page meeting-minutes-a4');
    expect(css).toContain('size: A4;');
    expect(css).toContain('margin: 16mm 14mm 18mm 14mm;');
    expect(css).toContain('display: table-header-group;');
    expect(css).toContain('break-inside: avoid;');
    expect(css).toContain('body:has(.mm-pdf-print-portal) > :not(.mm-pdf-print-portal)');
    expect(css).toContain("'Be Vietnam Pro'");
    expect(css).not.toContain('\u2014');
    expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const libSrc = readFileSync(new URL('../src/lib/meeting-minutes-print.ts', import.meta.url), 'utf8');
    expect(libSrc).toContain('SPDX-License-Identifier: AGPL-3.0-only');
    expect(libSrc).not.toContain('\u2014');
    expect(libSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});
