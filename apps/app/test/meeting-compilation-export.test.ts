// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Multi-Meeting Compilation Export Pack builder, sanitizers, concurrency helper,
// A4 PDF HTML, UTF-8 Markdown, Clean Share Pack, and print CSS hygiene (#12819, ADR-0047).
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  sectionsToText,
  type HighlightReelItem,
  type MeetingResults,
} from '@ludy/kernel-contract';
import {
  COMPILATION_CONCURRENCY,
  COMPILATION_MEETINGS_CAP,
  buildCompilationCleanShareText,
  buildCompilationMarkdown,
  buildCompilationPrintHtml,
  buildMeetingCompilationPack,
  compilationExportFilename,
  escapeHtml,
  escapeMarkdownCell,
  openCompilationPrintWindow,
  parseCompilationMomentMarkers,
  runWithConcurrency,
  safeDisplayName,
  selectMeetingsForCompilation,
  stripSensitiveTokens,
  validatePublishedMinutesUrl,
  type CompilationActionItemInput,
  type CompilationMeetingInput,
  type CompilationMember,
} from '../src/lib/meeting-compilation-export.ts';

const USER_AN = '11111111-1111-4111-8111-111111111111';
const USER_BINH = '22222222-2222-4222-8222-222222222222';
const MEETING_1 = '01900000-0000-7000-8000-000000012801';
const MEETING_2 = '01900000-0000-7000-8000-000000012802';
const NOW = new Date('2026-12-25T05:00:00.000Z'); // 2026-12-25 12:00 UTC+7

const MEMBERS: readonly CompilationMember[] = [
  { userId: USER_AN, displayName: 'Nguyễn Minh An', email: 'an@acme.test' },
  { userId: USER_BINH, displayName: 'Trần Quốc Bình', email: 'binh@acme.test' },
];

function makeAction(over: Partial<CompilationActionItemInput> = {}): CompilationActionItemInput {
  return {
    id: 'act-1',
    stage: 'published',
    status: 'accepted',
    title: 'Gửi hợp đồng bản cuối',
    who: 'An',
    whoUserId: USER_AN,
    when: 'thứ Sáu',
    whenDate: '2026-12-28',
    transcriptSeconds: 45,
    flags: [],
    tainted: false,
    taskId: 'task-1',
    positions: [],
    clean: true,
    suggestion: null,
    taskStatus: 'in_progress',
    ...over,
  };
}

function makeResults(meetingId: string, over: Partial<MeetingResults> & { items?: CompilationActionItemInput[] } = {}) {
  return {
    meetingId,
    isRecorder: true,
    draft: null,
    published: {
      id: `pub-${meetingId}`,
      feature: 'manual' as const,
      stage: 'published' as const,
      summary: 'Đã thống nhất lộ trình triển khai hệ thống kế toán cho khách hàng.',
      decisions: ['Chốt giá gói tiêu chuẩn 45 triệu đồng'],
      tainted: false,
    },
    items: [makeAction()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

describe('meeting-compilation-export (#12819)', () => {
  it('enforces ADR-0047 published-only gating, excludes drafts with accurate counts, and separates open vs completed actions', () => {
    const meetings: CompilationMeetingInput[] = [
      {
        id: MEETING_1,
        title: 'Họp khởi động dự án',
        startedAt: '2026-12-20T02:00:00.000Z',
        lengthSeconds: 2700,
        place: 'Phòng họp 2',
        results: makeResults(MEETING_1, {
          draft: {
            id: 'draft-ignored',
            feature: 'manual',
            stage: 'draft',
            summary: 'BÍ MẬT NHÁP KHÔNG ĐƯỢC XUẤT',
            decisions: ['Quyết định nháp bị cấm'],
            tainted: true,
          },
          items: [
            makeAction({ id: 'open-1', title: 'Chốt tiến độ tuần 1', taskStatus: 'in_progress' }),
            makeAction({
              id: 'done-1',
              title: 'Hoàn tất khảo sát hiện trạng',
              whoUserId: USER_BINH,
              whenDate: '2026-12-22',
              taskStatus: 'done',
            }),
            makeAction({
              id: 'draft-item-1',
              stage: 'draft',
              title: 'Đầu việc nháp không được xuất',
              taskStatus: null,
            }),
            makeAction({
              id: 'dismissed-1',
              status: 'dismissed',
              title: 'Đầu việc đã bỏ qua',
              taskStatus: null,
            }),
          ],
        }),
      },
      {
        id: MEETING_2,
        title: 'Họp rà soát nháp chưa chia sẻ',
        startedAt: '2026-12-22T03:00:00.000Z',
        results: {
          meetingId: MEETING_2,
          isRecorder: true,
          draft: {
            id: 'draft-only',
            feature: 'manual',
            stage: 'draft',
            summary: 'Nội dung nháp hoàn toàn chưa publish',
            decisions: ['Quyết định chỉ ở bản nháp'],
            tainted: true,
          },
          published: null,
          items: [makeAction({ id: 'draft-item-2', stage: 'draft', title: 'Việc nháp 2' })],
          transcriptDraft: 0,
          transcriptUnread: 0,
          transcriptUnreadKey: '',
        },
      },
    ];

    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      orgName: 'Công ty TNHH Minh Khang',
      scopeKind: 'party',
      scopeTitle: 'Khách hàng Đại Phát',
      dateRange: 'all',
      now: NOW,
      members: MEMBERS,
      meetings,
    });

    expect(pack.kpis.meetingsCount).toBe(2);
    expect(pack.kpis.publishedSummariesCount).toBe(1);
    expect(pack.kpis.excludedDraftMeetingsCount).toBe(1);
    expect(pack.kpis.excludedDraftItemsCount).toBe(2);
    expect(pack.kpis.decisionsCount).toBe(1);
    expect(pack.openActions).toHaveLength(1);
    expect(pack.openActions[0]?.title).toBe('Chốt tiến độ tuần 1');
    expect(pack.openActions[0]?.owner).toBe('Nguyễn Minh An');
    expect(pack.completedActions).toHaveLength(1);
    expect(pack.completedActions[0]?.title).toBe('Hoàn tất khảo sát hiện trạng');
    expect(pack.completedActions[0]?.owner).toBe('Trần Quốc Bình');
    expect(pack.completedActions[0]?.completed).toBe(true);

    const html = buildCompilationPrintHtml(pack);
    const md = buildCompilationMarkdown(pack);
    const share = buildCompilationCleanShareText(pack);

    for (const out of [html, md, share]) {
      expect(out).not.toContain('BÍ MẬT NHÁP KHÔNG ĐƯỢC XUẤT');
      expect(out).not.toContain('Quyết định nháp bị cấm');
      expect(out).not.toContain('Đầu việc nháp không được xuất');
      expect(out).not.toContain('Đầu việc đã bỏ qua');
      expect(out).not.toContain('Nội dung nháp hoàn toàn chưa publish');
      expect(out).not.toContain('Quyết định chỉ ở bản nháp');
    }
    expect(html).toContain('1 tóm tắt nháp, 2 đầu việc nháp');
    expect(md).toContain('1 tóm tắt nháp, 2 đầu việc nháp');
  });

  it('strips raw emails, UUIDs, media URLs, and media tickets across all 3 export formats', () => {
    const secretTicketUrl = 'https://app.ludy.vn/api/media/download?ticket=secret-token-999';
    const rawEmail = 'ceo.secret@example.com';
    const rawUuid = '99999999-9999-4999-8999-999999999999';

    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      orgName: `Minh Khang ${rawEmail}`,
      scopeKind: 'deal',
      scopeTitle: `Thương vụ ${rawUuid}`,
      now: NOW,
      members: [{ userId: USER_AN, displayName: null, email: 'an.hidden@acme.test' }],
      meetings: [
        {
          id: MEETING_1,
          title: `Đàm phán ${rawEmail}`,
          startedAt: '2026-12-23T02:30:00.000Z',
          results: makeResults(MEETING_1, {
            published: {
              id: 'pub-pii',
              feature: 'manual',
              stage: 'published',
              summary: `Liên hệ ${rawEmail}, hồ sơ ${rawUuid}, xem ghi âm ${secretTicketUrl}`,
              decisions: [`Gửi bảng giá cho ${rawEmail} và đính kèm /api/stream/tickets?sig=abc`],
              tainted: false,
            },
            items: [
              makeAction({
                id: 'act-pii',
                title: `Xác nhận ${rawEmail} (${rawUuid})`,
                who: 'owner@example.com',
                whoUserId: USER_AN,
              }),
            ],
          }),
        },
      ],
      highlights: [
        {
          highlightId: 'hl-1',
          meetingId: MEETING_1,
          meetingTitle: 'Đàm phán',
          meetingStartedAt: '2026-12-23T02:30:00.000Z',
          startSeconds: 95,
          endSeconds: 112,
          clipEndSeconds: 115,
          quote: `Gửi biên bản qua ${rawEmail} với file ${secretTicketUrl}`,
          speakerLabel: 'speaker@example.com',
          captionSegments: [],
          mine: false,
          markedBy: rawUuid,
          hasAudio: true,
          hasVideo: false,
          durationSeconds: 17,
        } satisfies HighlightReelItem,
      ],
    });

    expect(safeDisplayName('user@example.com')).toBeNull();
    expect(safeDisplayName(rawUuid)).toBeNull();
    expect(stripSensitiveTokens(`Mail ${rawEmail} link ${secretTicketUrl}`)).not.toContain('@');
    expect(stripSensitiveTokens('Nghe ghi âm /api/media/file.mp3 và /api/stream/live nhé')).toBe('Nghe ghi âm và nhé');
    expect(stripSensitiveTokens('Link https://app.ludy.vn/doc?access_token=xyz&foo=1 và /x?key=secret')).toBe('Link và');
    expect(pack.openActions[0]?.owner).toBe('Chưa phân công');
    expect(pack.highlights[0]?.speaker).toBe('Người tham dự');
    expect(pack.highlights[0]?.markedBy).toBe('Thành viên');

    const html = buildCompilationPrintHtml(pack);
    const md = buildCompilationMarkdown(pack);
    const share = buildCompilationCleanShareText(pack);

    for (const out of [html, md, share]) {
      expect(out).not.toContain(rawEmail);
      expect(out).not.toContain('an.hidden@acme.test');
      expect(out).not.toContain('owner@example.com');
      expect(out).not.toContain('speaker@example.com');
      expect(out).not.toContain(rawUuid);
      expect(out).not.toContain(MEETING_1);
      expect(out).not.toContain('secret-token-999');
      expect(out).not.toContain('/api/media/');
      expect(out).not.toContain('/api/stream/');
    }
  });

  it('redacts inline prefixed emails, mailto/angle-bracket emails, Markdown links with sensitive targets, and inline UUIDs/paths while preserving normal prose', () => {
    const inlineUuid = '99999999-9999-4999-8999-999999999999';

    // Direct stripSensitiveTokens unit coverage
    expect(stripSensitiveTokens('Liên hệ Email:mai@example.com ngay')).toBe('Liên hệ Email: ngay');
    expect(stripSensitiveTokens('Gửi <mai@example.com> và mailto:mai@example.com hôm nay')).toBe('Gửi và hôm nay');
    expect(stripSensitiveTokens('Email:<mai@example.com>')).toBe('Email:');
    expect(stripSensitiveTokens('Xem [recording](/api/media/file?ticket=abc) nhé')).toBe('Xem recording nhé');
    expect(stripSensitiveTokens('Ảnh ![clip](/api/media/clip.mp4) và [mail](mailto:mai@example.com)')).toBe(
      'Ảnh clip và mail',
    );
    expect(stripSensitiveTokens('[mai@example.com](mailto:mai@example.com)')).toBe('');
    expect(stripSensitiveTokens(`Hồ sơ ID:${inlineUuid} và ref:(${inlineUuid})`)).toBe('Hồ sơ ID: và ref:');
    expect(
      stripSensitiveTokens(
        'Nghe file:/api/media/file?ticket=abc, link=https://app.ludy.vn/doc?token=xyz. và https://app.ludy.vn/meetings/01900000-0000-7000-8000-000000012801',
      ),
    ).toBe('Nghe file:, link=. và');

    // Emails glued to suffixes, URLs with commas/balanced parens, Markdown titles, hex-prefixed UUIDs, and slash prose
    expect(stripSensitiveTokens('mai@example.com-0901234567 và mai@example.com-Sales và mai@example.com...word')).toBe(
      '-0901234567 và -Sales và ...word',
    );
    expect(stripSensitiveTokens('link:https://app.ludy.vn/doc?ids=1,2&token=xyz')).toBe('link:');
    expect(stripSensitiveTokens('file:/api/media/a(1).mp4?ticket=abc')).toBe('file:');
    expect(stripSensitiveTokens('Xem [rec](/api/media/a(1).mp4?ticket=abc "t") nhé')).toBe('Xem rec nhé');
    expect(stripSensitiveTokens('[broken](no close và [recording](/api/media/file?ticket=abc)')).toBe(
      '[broken](no close và recording',
    );
    expect(stripSensitiveTokens('24/12/2026:mai@example.com và Anh/chị:mai@example.com')).toBe(
      '24/12/2026: và Anh/chị:',
    );
    expect(stripSensitiveTokens('Link app.ludy.vn/doc?token=xyz nhé')).toBe('Link nhé');
    expect(stripSensitiveTokens(`ref${inlineUuid}`)).toBe('ref');
    expect(safeDisplayName('mai@example.com,nam@example.com')).toBeNull();
    expect(safeDisplayName('Email:mai@example.com')).toBeNull();

    // Normal non-PII text and safe Markdown links are preserved
    expect(
      stripSensitiveTokens(
        'Ngày 24/12/2026: chốt gói 45 triệu/năm (giảm 10%), xem [Tài liệu](https://example.com/public).',
      ),
    ).toBe('Ngày 24/12/2026: chốt gói 45 triệu/năm (giảm 10%), xem [Tài liệu](https://example.com/public).');

    // End-to-end check across PDF HTML, Markdown, and Clean Share Pack
    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      orgName: 'Công ty Minh Khang',
      scopeKind: 'party',
      scopeTitle: 'Khách hàng Đại Phát',
      now: NOW,
      meetings: [
        {
          id: MEETING_1,
          title: 'Họp rà soát hợp đồng',
          startedAt: '2026-12-23T02:30:00.000Z',
          results: makeResults(MEETING_1, {
            published: {
              id: 'pub-inline-pii',
              feature: 'manual',
              stage: 'published',
              summary: [
                'Liên hệ Email:mai@example.com hoặc <mai@example.com> (mailto:mai@example.com).',
                `Xem [recording](/api/media/file?ticket=abc) và hồ sơ ID:${inlineUuid}.`,
                'Tài liệu công khai: [Hướng dẫn](https://example.com/public) ngày 24/12/2026.',
              ].join('\n'),
              decisions: ['Chốt gói 45 triệu/năm; bản ghi [recording](/api/media/file?ticket=abc)'],
              tainted: false,
            },
            items: [
              makeAction({
                id: 'act-inline',
                title: `Gửi Email:mai@example.com mã:${inlineUuid}`,
                who: '<mai@example.com>',
                whoUserId: null,
              }),
            ],
          }),
        },
      ],
    });

    const html = buildCompilationPrintHtml(pack);
    const md = buildCompilationMarkdown(pack);
    const share = buildCompilationCleanShareText(pack);

    for (const out of [html, md, share]) {
      expect(out).not.toContain('mai@example.com');
      expect(out).not.toContain('mailto:');
      expect(out).not.toContain('/api/media/file');
      expect(out).not.toContain('ticket=abc');
      expect(out).not.toContain(inlineUuid);
      expect(out).toContain('Chốt gói 45 triệu/năm');
    }
    expect(html).toContain('24/12/2026');
    expect(md).toContain('24/12/2026');
    expect(pack.openActions[0]?.owner).toBe('Chưa phân công');
  });

  it('recognizes all 6 canonical moment marker tags plus [Báo giá] and [Theo dõi], enforces recorder-only gating, and omits from Clean Share Pack by default', () => {
    const notesBody = [
      '[01:15] [Quyết định] Chốt triển khai giai đoạn 1',
      '[02:30] [Báo giá] Giảm 10% cho gói năm',
      '[03:45] [Theo dõi] Gửi phụ lục cho kế toán trước thứ Sáu',
      '[04:10] [Rủi ro] Cần kiểm tra băng thông chi nhánh',
      '[05:00] [Câu hỏi] Hỗ trợ xuất hóa đơn hàng loạt không?',
      '[1:02:05] [Quan trọng] Ký biên bản nghiệm thu ngày 30',
      '[06:00] [constructor] Không được crash Object.prototype',
      '[06:10] [toString] Không được crash Object.prototype',
      'Ghi chú cá nhân không có mốc thời gian không được xuất',
    ].join('\n');

    const parsed = parseCompilationMomentMarkers(notesBody, {
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt giá',
      meetingDateLabel: '24/12/2026 09:30',
      locale: 'vi',
    });

    expect(parsed.map((m) => m.category)).toEqual([
      'decision',
      'pricing',
      'action',
      'risk',
      'question',
      'important',
    ]);
    expect(parsed[1]?.note).toBe('Giảm 10% cho gói năm');
    expect(parsed[2]?.note).toBe('Gửi phụ lục cho kế toán trước thứ Sáu');
    expect(parsed[5]?.timeLabel).toBe('01:02:05');

    // Non-recorder meeting MUST NEVER leak private markers even if includePrivateMarkers is true.
    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      scopeKind: 'project',
      scopeTitle: 'Dự án ERP 2027',
      now: NOW,
      includePrivateMarkers: true,
      meetings: [
        {
          id: MEETING_1,
          title: 'Cuộc họp của người ghi',
          startedAt: '2026-12-24T02:30:00.000Z',
          results: makeResults(MEETING_1, { isRecorder: true }),
          notesBody,
        },
        {
          id: MEETING_2,
          title: 'Cuộc họp của người khác',
          startedAt: '2026-12-24T04:00:00.000Z',
          results: makeResults(MEETING_2, { isRecorder: false }),
          notesBody: '[00:30] [Báo giá] GHI CHÚ NGƯỜI KHÁC CẤM LỘ',
        },
      ],
    });

    expect(pack.privateMarkers).toHaveLength(6);
    const md = buildCompilationMarkdown(pack);
    const html = buildCompilationPrintHtml(pack);
    const cleanShare = buildCompilationCleanShareText(pack);

    expect(md).toContain('Giảm 10% cho gói năm');
    expect(html).toContain('Gửi phụ lục cho kế toán trước thứ Sáu');
    expect(md).not.toContain('GHI CHÚ NGƯỜI KHÁC CẤM LỘ');
    expect(html).not.toContain('GHI CHÚ NGƯỜI KHÁC CẤM LỘ');
    // Clean Share Pack omits private markers by default!
    expect(cleanShare).not.toContain('Giảm 10% cho gói năm');
    expect(cleanShare).not.toContain('MỐC GHI CHÚ RIÊNG');
  });

  it('preserves Unicode NFC Vietnamese, escapes XSS/CSP payloads in HTML, and neutralizes Markdown table/BiDi/lone-surrogate injection', () => {
    // NFD decomposed Vietnamese ("Tiếng Việt") + BiDi RLO (\u202e) + C0 control + lone high surrogate (\ud800) + XSS + pipe/newline
    const nfdVietnamese = 'Tiếng Việt đầy đủ dấu'.normalize('NFD');
    const malicious = `${nfdVietnamese} | col2\n| injected |\u202e\u0007\ud800<script>alert(1)</script><img src=x onerror=alert(2)>`;

    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      orgName: 'Công ty Cổ phần Ánh Dương',
      scopeKind: 'party',
      scopeTitle: malicious,
      now: NOW,
      meetings: [
        {
          id: MEETING_1,
          title: malicious,
          startedAt: '2026-12-24T03:00:00.000Z',
          results: makeResults(MEETING_1, {
            items: [makeAction({ id: 'act-xss', title: malicious })],
          }),
        },
      ],
    });

    const html = buildCompilationPrintHtml(pack);
    const md = buildCompilationMarkdown(pack);

    // Unicode NFC preserved (never WinAnsi ASCII stripped)
    expect(pack.scopeTitle).toContain('Tiếng Việt đầy đủ dấu'.normalize('NFC'));
    expect(html).toContain('Tiếng Việt đầy đủ dấu'.normalize('NFC'));
    expect(md).toContain('Tiếng Việt đầy đủ dấu'.normalize('NFC'));

    // XSS & CSP hygiene
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(escapeHtml('<svg onload=1>')).toBe('&lt;svg onload=1&gt;');

    // Markdown table cells neutralized (escaped pipe, no raw newline, no BiDi/control/lone surrogate)
    expect(escapeMarkdownCell('a | b\nc\u202e\ud800')).toBe('a \\| b c');
    expect(md).not.toContain('\u202e');
    expect(md).not.toContain('\u0007');
    expect(md).not.toContain('\ud800');
    expect(md).toContain('\\| col2');

    // Safe ASCII filename
    const filename = compilationExportFilename(pack, 'md');
    expect(filename).toMatch(/^ho-so-cuoc-hop-[a-z0-9-]+-2026-12-25\.md$/);
  });

  it('validates optional published minutesLink URLs strictly (https: or safe same-origin relative path only)', () => {
    expect(validatePublishedMinutesUrl('https://app.ludy.vn/-/minutes#abc123')).toBe(
      'https://app.ludy.vn/-/minutes#abc123',
    );
    expect(validatePublishedMinutesUrl('/-/minutes#token-ok')).toBe('/-/minutes#token-ok');
    expect(validatePublishedMinutesUrl('javascript:alert(1)')).toBeNull();
    expect(validatePublishedMinutesUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(validatePublishedMinutesUrl('http://insecure.example.com/minutes')).toBeNull();
    expect(validatePublishedMinutesUrl('//evil.example.com/phish')).toBeNull();
    expect(validatePublishedMinutesUrl('/../etc/passwd')).toBeNull();
    expect(validatePublishedMinutesUrl('/%2e%2e/etc/passwd')).toBeNull();
    expect(validatePublishedMinutesUrl('https://app.ludy.vn/../secret')).toBeNull();
    expect(validatePublishedMinutesUrl('https://user:pass@app.ludy.vn/-/minutes')).toBeNull();
    expect(validatePublishedMinutesUrl('https://app.ludy.vn/api/media/file.mp3')).toBeNull();
    expect(validatePublishedMinutesUrl('https://app.ludy.vn/-/minutes?ticket=secret')).toBeNull();
    expect(validatePublishedMinutesUrl('https://app.ludy.vn/-/minutes\u202e')).toBeNull();

    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      scopeKind: 'party',
      scopeTitle: 'Khách hàng A',
      now: NOW,
      includeMinutesLinks: true,
      meetings: [
        {
          id: MEETING_1,
          title: 'Họp 1',
          startedAt: '2026-12-24T03:00:00.000Z',
          results: makeResults(MEETING_1),
          publishedMinutesUrl: 'https://app.ludy.vn/-/minutes#pub1',
        },
        {
          id: MEETING_2,
          title: 'Họp 2',
          startedAt: '2026-12-24T04:00:00.000Z',
          results: makeResults(MEETING_2),
          publishedMinutesUrl: 'javascript:alert(1)',
        },
      ],
    });

    const share = buildCompilationCleanShareText(pack);
    expect(share).toContain('https://app.ludy.vn/-/minutes#pub1');
    expect(share).not.toContain('javascript:');
  });

  it('caps selection at 20 most recent meetings with truncation notice and respects Vietnam UTC+7 date ranges', () => {
    const manyMeetings: CompilationMeetingInput[] = Array.from({ length: 25 }, (_, i) => ({
      id: `01900000-0000-7000-8000-0000000129${String(i).padStart(2, '0')}`,
      title: `Cuộc họp số ${i + 1}`,
      startedAt: new Date(Date.UTC(2026, 11, 1 + i, 2, 0, 0)).toISOString(),
      results: makeResults(`01900000-0000-7000-8000-0000000129${String(i).padStart(2, '0')}`),
    }));

    expect(COMPILATION_MEETINGS_CAP).toBe(20);
    const selAll = selectMeetingsForCompilation(manyMeetings, 'all', NOW);
    expect(selAll.matchingCount).toBe(25);
    expect(selAll.selected).toHaveLength(20);
    expect(selAll.truncatedCount).toBe(5);
    // Keeps newest 20 (indices 5..24 -> meetings 6..25), ordered chronologically
    expect(selAll.selected[0]?.title).toBe('Cuộc họp số 6');
    expect(selAll.selected[19]?.title).toBe('Cuộc họp số 25');

    const sel7d = selectMeetingsForCompilation(manyMeetings, '7d', NOW);
    // 7d inclusive of 2026-12-25: Dec 19..25 -> 7 meetings
    expect(sel7d.selected).toHaveLength(7);
    expect(sel7d.truncatedCount).toBe(0);

    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      scopeKind: 'hub',
      now: NOW,
      meetings: manyMeetings,
    });
    expect(pack.truncated).toBe(true);
    expect(pack.totalMatchingCount).toBe(25);
    expect(pack.includedCount).toBe(20);
    expect(buildCompilationPrintHtml(pack)).toContain('20/25');
  });

  it('enforces bounded concurrency = 3 and cooperative AbortSignal cancellation', async () => {
    expect(COMPILATION_CONCURRENCY).toBe(3);
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);

    const settled = await runWithConcurrency(items, COMPILATION_CONCURRENCY, async (n) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return n * 2;
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(settled.map((s) => (s.ok ? s.value : -1))).toEqual(items.map((n) => n * 2));

    // Abort stops starting further items
    const controller = new AbortController();
    const started: number[] = [];
    await runWithConcurrency(
      items,
      2,
      async (n) => {
        started.push(n);
        if (started.length >= 2) controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return n;
      },
      controller.signal,
    );
    expect(started.length).toBeLessThan(items.length);
  });

  it('opens Blob print tab with opener cleared, falls back to standalone HTML download when popup blocked, and revokes Blob URLs', () => {
    vi.useFakeTimers();
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => {
      const next = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(next);
      return next;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    try {
      // Case 1: popup allowed
      const replaced: string[] = [];
      const fakeWin = {
        opener: {} as unknown,
        location: { replace: (u: string) => replaced.push(u) },
        close: vi.fn(),
      };
      (globalThis as unknown as { window: unknown }).window = { open: vi.fn(() => fakeWin) };

      const opened = openCompilationPrintWindow('<html>tab</html>', 'pack.html', '<html>dl</html>');
      expect(opened).toBe(true);
      expect(fakeWin.opener).toBeNull();
      expect(replaced).toEqual(['blob:test-1']);
      vi.advanceTimersByTime(60_000);
      expect(revokedUrls).toContain('blob:test-1');

      // Case 2: popup blocked -> standalone HTML download fallback
      let clickedDownload = '';
      const fakeAnchor = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        click: vi.fn(() => {
          clickedDownload = fakeAnchor.download;
        }),
        remove: vi.fn(),
      };
      (globalThis as unknown as { window: unknown }).window = { open: vi.fn(() => null) };
      (globalThis as unknown as { document: unknown }).document = {
        createElement: vi.fn(() => fakeAnchor),
        body: { appendChild: vi.fn(), removeChild: vi.fn() },
      };

      const fallbackOpened = openCompilationPrintWindow('<html>tab</html>', 'pack-fallback.html', '<html>dl</html>');
      expect(fallbackOpened).toBe(false);
      expect(clickedDownload).toBe('pack-fallback.html');
      expect(fakeAnchor.rel).toBe('noopener');
      expect(fakeAnchor.remove).toHaveBeenCalled();
      // Tab blob URL was revoked immediately; download blob URL revoked after delay
      expect(revokedUrls).toContain('blob:test-2');
      vi.advanceTimersByTime(60_000);
      expect(revokedUrls).toContain('blob:test-3');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      (globalThis as unknown as { window: unknown }).window = origWindow;
      (globalThis as unknown as { document: unknown }).document = origDocument;
      vi.useRealTimers();
    }
  });

  it('preserves structured template section headings and highlightsTruncated notice in PDF HTML and Markdown', () => {
    const structuredSummary = sectionsToText('customer', [
      { key: 'needs', text: 'Cần triển khai quản lý công nợ đa chi nhánh.' },
      { key: 'next_steps', text: 'Gửi hợp đồng mẫu vào thứ Hai.' },
    ]);
    const pack = buildMeetingCompilationPack({
      locale: 'vi',
      orgName: 'Công ty Minh Khang',
      scopeKind: 'party',
      scopeTitle: 'Khách hàng Đại Phát',
      now: NOW,
      highlightsTruncated: true,
      meetings: [
        {
          id: MEETING_1,
          title: 'Họp khảo sát nhu cầu',
          startedAt: '2026-12-24T03:00:00.000Z',
          summaryTemplate: 'customer',
          results: makeResults(MEETING_1, {
            published: {
              id: `pub-${MEETING_1}`,
              feature: 'manual',
              stage: 'published',
              summary: structuredSummary,
              decisions: [],
              tainted: false,
            },
          }),
        },
      ],
      highlights: [
        {
          highlightId: 'hl-trunc-1',
          meetingId: MEETING_1,
          meetingTitle: 'Họp khảo sát nhu cầu',
          meetingStartedAt: '2026-12-24T03:00:00.000Z',
          startSeconds: 30,
          endSeconds: 45,
          clipEndSeconds: 50,
          quote: 'Cần đồng bộ dữ liệu tồn kho theo thời gian thực.',
          speakerLabel: 'Nguyễn Minh An',
          captionSegments: [],
          mine: false,
          markedBy: 'Nguyễn Minh An',
          hasAudio: true,
          hasVideo: false,
          durationSeconds: 15,
        },
      ],
    });

    expect(pack.highlightsTruncated).toBe(true);
    expect(pack.meetings[0]?.sections.map((s) => s.title)).toEqual([
      'Nhu cầu của khách hàng',
      'Bước tiếp theo đã thống nhất',
    ]);
    const html = buildCompilationPrintHtml(pack);
    const md = buildCompilationMarkdown(pack);
    expect(html).toContain('Nhu cầu của khách hàng');
    expect(html).toContain('đoạn nổi bật đầu tiên');
    expect(md).toContain('**Nhu cầu của khách hàng**');
    expect(md).toContain('đoạn nổi bật đầu tiên');
  });

  it('contains zero raw hex color literals in meeting-compilation-print.css (even inside comments)', () => {
    const css = readFileSync(new URL('../src/styles/meeting-compilation-print.css', import.meta.url), 'utf8');
    expect(css).toContain('SPDX-License-Identifier: AGPL-3.0-only');
    expect(css).toContain('@page meeting-compilation-a4');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
