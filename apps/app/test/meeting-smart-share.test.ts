// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Web Smart Post-Meeting Share & Audience Suggestions (Issue #12525, ADR-0047 Safe).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MEETING_ZALO_DRAFT_MAX,
  REDACTION_MARK_BY_KIND,
  type ActionItemView,
  type FollowupRecipient,
  type MeetingLink,
  type MeetingResults,
} from '@ludy/kernel-contract';
import {
  SMART_SHARE_FORMATS,
  SMART_SHARE_ZALO_MAX,
  buildSmartSharePack,
  buildSmartShareVyPolishPrompt,
  canShowSmartShare,
  detectRedactionMarks,
  extractSmartShareAudiences,
  filterPublishedShareActionItems,
  getSmartShareCopy,
  recommendSmartShareFormat,
  scrubExternalShareText,
  type SmartShareMember,
} from '../src/lib/meeting-smart-share.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012525';
const USER_AN = '11111111-1111-4111-8111-111111111111';
const USER_BINH = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '33333333-3333-4333-8333-333333333333';
const DEAL_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';
const CAL_ID = '66666666-6666-4666-8666-666666666666';

const MEMBERS: readonly SmartShareMember[] = [
  { userId: USER_AN, displayName: 'Nguyễn Văn An', email: 'an@example.com' },
  { userId: USER_BINH, displayName: 'Trần Thị Bình', email: 'binh@example.com' },
];

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    updatedAt: '2026-12-24T08:00:00.000Z',
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá chính thức cho khách hàng',
    who: 'An',
    whoUserId: USER_AN,
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    transcriptSeconds: 42,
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
    isRecorder: true,
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      updatedAt: '2026-12-24T08:00:00.000Z',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'SECRET_DRAFT_SUMMARY không bao giờ được lọt ra ngoài',
      decisions: ['SECRET_DRAFT_DECISION'],
      tainted: true,
    },
    published: {
      id: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
      updatedAt: '2026-12-24T09:00:00.000Z',
      feature: 'meetings.summary',
      stage: 'published',
      summary: 'Hai bên thống nhất triển khai gói quản trị bán hàng trong tháng 1.',
      decisions: ['Chốt phạm vi giai đoạn 1', 'Hoàn tất hợp đồng trước 30/12'],
      tainted: false,
    },
    items: [
      makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', stage: 'published', status: 'accepted', tainted: false }),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        stage: 'draft',
        title: 'SECRET_DRAFT_ACTION_ITEM',
        tainted: false,
      }),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        stage: 'published',
        title: 'SECRET_TAINTED_PUBLISHED_ITEM',
        tainted: true,
      }),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        stage: 'published',
        status: 'dismissed',
        title: 'SECRET_DISMISSED_PUBLISHED_ITEM',
        tainted: false,
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

describe('meeting-smart-share ADR-0047 safety gate', () => {
  it('blocks viewer and missing roles', () => {
    expect(canShowSmartShare({ role: 'viewer', results: makeResults() })).toEqual({
      allowed: false,
      reason: 'viewer',
    });
    expect(canShowSmartShare({ role: undefined, results: makeResults() })).toEqual({
      allowed: false,
      reason: 'viewer',
    });
    expect(canShowSmartShare({ role: '', results: makeResults() })).toEqual({
      allowed: false,
      reason: 'viewer',
    });
  });

  it('blocks unpublished (draft-only) and tainted published minutes', () => {
    expect(canShowSmartShare({ role: 'owner', results: makeResults({ published: null }) })).toEqual({
      allowed: false,
      reason: 'unpublished',
    });
    expect(
      canShowSmartShare({
        role: 'member',
        results: makeResults({
          published: {
            ...makeResults().published!,
            tainted: true,
          },
        }),
      }),
    ).toEqual({
      allowed: false,
      reason: 'tainted',
    });
  });

  it('filters action items strictly to stage === published && !tainted && status !== dismissed', () => {
    const filtered = filterPublishedShareActionItems(makeResults().items);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.title).toBe('Gửi báo giá chính thức cho khách hàng');
  });

  it('never leaks draft, tainted, or dismissed content into any of the 4 VI/EN formats', () => {
    const results = makeResults();
    for (const locale of ['vi', 'en'] as const) {
      for (const format of SMART_SHARE_FORMATS) {
        const pack = buildSmartSharePack({
          role: 'owner',
          results,
          format,
          locale,
          title: 'Họp triển khai quý 1',
          occurredAtLabel: '24/12/2026',
          orgMembers: MEMBERS,
        });
        expect(pack.ok).toBe(true);
        if (!pack.ok) continue;
        expect(pack.text).not.toContain('SECRET_DRAFT_SUMMARY');
        expect(pack.text).not.toContain('SECRET_DRAFT_DECISION');
        expect(pack.text).not.toContain('SECRET_DRAFT_ACTION_ITEM');
        expect(pack.text).not.toContain('SECRET_TAINTED_PUBLISHED_ITEM');
        expect(pack.text).not.toContain('SECRET_DISMISSED_PUBLISHED_ITEM');
        expect(pack.text).toContain('Gửi báo giá chính thức cho khách hàng');
      }
    }
  });
});

describe('meeting-smart-share PII scrubbing and Zalo 2000-char bound', () => {
  it('scrubs URLs, bare links, /api paths, emails, phones, UUIDs, CCCD/MST, and long dashes while keeping valid prose', () => {
    const dirty = [
      'Liên hệ khach@example.net hoặc https://files.example.com/bao-gia?ticket=abc và www.demo.vn/x cùng portal.example.com',
      'Link nội bộ /api/meetings/123/audio?ticket=xyz và zalo.me/g/room123',
      'SĐT: +84 912 345 678 hoặc +84.912.345.678 đã đổi hoặc +84 (0)912 345 678 hoặc (+84) 912 345 678 hoặc (+84)912345678 hoặc (84) 912 345 678 hoặc +84 91 234 56 78 hoặc +84 9 1234 5678 hoặc 84912345678 hoặc 0912.345.678 hoặc (028) 3822 1234',
      'Số quốc tế và nội địa: +33 6 12 34 56 78, +49 30 12 34 56 78, 09 1234 5678, 028 38256789, 024 38256789, 091 2345678, 090 123 45 67, 0912\u00a0345\u00a0678',
      '0912 345 678\n0987 654 321 và 0901 234 567 0999 888 777',
      '0912 345 678\n15 người tham dự',
      'UUID 11111111-1111-4111-8111-111111111111 và CCCD: 079\u00a0123\u00a0456\u00a0789 và CMND 012.345.678 và STK 190.345.678 được dùng và STK 190.345.679 để chuyển',
      'STK Vietcombank 1234567890, chuyển vào số tài khoản 19001234567, mã số thuế là 3701234567, căn cước công dân: 001095012345',
      'Gửi MST, thanh toán 50.000.000 đồng; gửi CCCD cọc 20.000.000đ; gửi CMND phí 10.000.000 VND',
      'Doanh thu +500.000.000đ, họp ngày 05-01-2026 14:00 và lịch 08.02.2026 09:30',
      'Giao hàng TP.HCM/Hà Nội \u2014 giá 1.500.000/tháng \u2013 Mr.An/Ms.Binh theo 01.2026.TT/BTC',
    ].join('\n');

    const cleaned = scrubExternalShareText(dirty);
    expect(cleaned).not.toContain('khach@example.net');
    expect(cleaned).not.toContain('https://');
    expect(cleaned).not.toContain('www.demo.vn');
    expect(cleaned).not.toContain('portal.example.com');
    expect(cleaned).not.toContain('/api/meetings');
    expect(cleaned).not.toContain('zalo.me');
    expect(cleaned).not.toContain('912 345 678');
    expect(cleaned).not.toContain('912345678');
    expect(cleaned).not.toContain('912.345.678');
    expect(cleaned).not.toContain('(0)912');
    expect(cleaned).not.toContain('91 234 56 78');
    expect(cleaned).not.toContain('56 78');
    expect(cleaned).not.toContain('9 1234 5678');
    expect(cleaned).not.toContain('84912345678');
    expect(cleaned).not.toContain('028 38256789');
    expect(cleaned).not.toContain('024 38256789');
    expect(cleaned).not.toContain('091 2345678');
    expect(cleaned).not.toContain('090 123 45 67');
    expect(cleaned).not.toContain('09 1234 5678');
    expect(cleaned).not.toContain('+33');
    expect(cleaned).not.toContain('+49');
    expect(cleaned).not.toContain('56 78');
    expect(cleaned).not.toContain('0912.345.678');
    expect(cleaned).not.toContain('0987 654 321');
    expect(cleaned).not.toContain('0901 234 567');
    expect(cleaned).not.toContain('0999 888 777');
    expect(cleaned).not.toContain('3822 1234');
    expect(cleaned).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(cleaned).not.toContain('079');
    expect(cleaned).not.toContain('012.345.678');
    expect(cleaned).not.toContain('190.345.678');
    expect(cleaned).not.toContain('190.345.679');
    expect(cleaned).not.toContain('1234567890');
    expect(cleaned).not.toContain('19001234567');
    expect(cleaned).not.toContain('3701234567');
    expect(cleaned).not.toContain('001095012345');
    expect(cleaned).not.toMatch(/[\u2013\u2014]/);
    // Valid Vietnamese business prose, amounts, headcounts, and date+time strings are preserved.
    expect(cleaned).toContain('đã đổi');
    expect(cleaned).toContain('được dùng');
    expect(cleaned).toContain('để chuyển');
    expect(cleaned).toContain('50.000.000 đồng');
    expect(cleaned).toContain('20.000.000đ');
    expect(cleaned).toContain('10.000.000 VND');
    expect(cleaned).toContain('15 người tham dự');
    expect(cleaned).toContain('+500.000.000đ');
    expect(cleaned).toContain('05-01-2026 14:00');
    expect(cleaned).toContain('08.02.2026 09:30');
    expect(cleaned).toContain('TP.HCM/Hà Nội');
    expect(cleaned).toContain('1.500.000/tháng');
    expect(cleaned).toContain('Mr.An/Ms.Binh');
    expect(cleaned).toContain('01.2026.TT/BTC');
  });

  it('preserves ISO due dates and REDACTION_MARK_BY_KIND markers on action items containing STK/MST/CCCD', () => {
    const results = makeResults({
      items: [
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa91',
          title: 'Gửi STK cho khách',
          who: 'An',
          whoUserId: null,
          when: 'Thứ Sáu',
          whenDate: '2026-12-26',
        }),
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa92',
          title: `Gửi ${REDACTION_MARK_BY_KIND.national_id} bổ sung MST`,
          who: 'Bình',
          whoUserId: null,
          when: 'Thứ Bảy',
          whenDate: '2026-12-27',
        }),
      ],
    });

    for (const format of ['client_safe', 'zalo_quick'] as const) {
      const pack = buildSmartSharePack({
        role: 'owner',
        results,
        format,
        locale: 'vi',
        title: 'Họp đối soát',
      });
      expect(pack.ok).toBe(true);
      if (!pack.ok) continue;
      expect(pack.text).toContain('Gửi STK cho khách');
      expect(pack.text).toContain('2026-12-26');
      expect(pack.text).toContain(REDACTION_MARK_BY_KIND.national_id);
      expect(pack.text).toContain('2026-12-27');
      expect(pack.redaction.hasRedactionMarks).toBe(true);
    }
  });

  it('bounds zalo_quick strictly to MEETING_ZALO_DRAFT_MAX (2000) chars without splitting surrogate pairs', () => {
    expect(SMART_SHARE_ZALO_MAX).toBe(MEETING_ZALO_DRAFT_MAX);
    expect(SMART_SHARE_ZALO_MAX).toBe(2000);

    const longSummary = `${'Nội dung chốt tiến độ triển khai dự án cùng khách hàng 🚀 '.repeat(80)}`;
    const pack = buildSmartSharePack({
      role: 'owner',
      results: makeResults({
        published: {
          ...makeResults().published!,
          summary: longSummary,
        },
      }),
      format: 'zalo_quick',
      locale: 'vi',
      title: 'Họp tổng kết dự án',
    });

    expect(pack.ok).toBe(true);
    if (!pack.ok) return;
    expect(pack.maxChars).toBe(2000);
    expect(pack.truncated).toBe(true);
    expect(pack.charCount).toBeLessThanOrEqual(2000);
    expect(pack.text.length).toBeLessThanOrEqual(2000);
    expect(pack.text.endsWith('...')).toBe(true);
    // Verify no lone surrogate at truncation boundary.
    expect(pack.text).toBe(pack.text.toWellFormed());
  });

  it('produces structured subject and body for followup_email in both VI and EN', () => {
    const viPack = buildSmartSharePack({
      role: 'member',
      results: makeResults(),
      format: 'followup_email',
      locale: 'vi',
      title: 'Họp chốt kế hoạch tháng 1',
      occurredAtLabel: '24/12/2026',
      orgMembers: MEMBERS,
    });
    expect(viPack.ok).toBe(true);
    if (viPack.ok) {
      expect(viPack.subject).toContain('Tóm tắt sau họp');
      expect(viPack.body).toContain('1. Tóm tắt cuộc họp');
      expect(viPack.body).toContain('Nguyễn Văn An');
    }

    const enPack = buildSmartSharePack({
      role: 'member',
      results: makeResults(),
      format: 'followup_email',
      locale: 'en',
      title: 'Q1 Planning Call',
      occurredAtLabel: '2026-12-24',
      orgMembers: MEMBERS,
    });
    expect(enPack.ok).toBe(true);
    if (enPack.ok) {
      expect(enPack.subject).toContain('Meeting follow-up: Q1 Planning Call');
      expect(enPack.body).toContain('1. Summary');
      expect(enPack.body).toContain('2. Decisions');
      expect(enPack.body).toContain('3. Action items');
    }

    // Staff member with no displayName falls back to item.who in followup_email (never leaks staff email),
    // and selecting an email-only chip never puts an email address into the greeting.
    const noDisplayPack = buildSmartSharePack({
      role: 'member',
      results: makeResults(),
      format: 'followup_email',
      locale: 'vi',
      title: 'Họp chốt kế hoạch tháng 1',
      orgMembers: [{ userId: USER_AN, displayName: null, email: 'internal-staff@example.com' }],
      selectedAudiences: [
        {
          id: `reader:${USER_BINH}`,
          kind: 'reader',
          category: 'internal',
          label: 'binh@example.com',
          recommendedFormat: 'internal_team',
        },
      ],
    });
    expect(noDisplayPack.ok).toBe(true);
    if (noDisplayPack.ok) {
      expect(noDisplayPack.body).not.toContain('internal-staff@example.com');
      expect(noDisplayPack.body).not.toContain('binh@example.com');
      expect(noDisplayPack.body).toContain('An');
    }
  });
});

describe('meeting-smart-share redaction detection, audiences, and Vy prompt safety', () => {
  it('detects all REDACTION_MARK_BY_KIND markers including NFD-decomposed Vietnamese text', () => {
    for (const [kind, mark] of Object.entries(REDACTION_MARK_BY_KIND)) {
      const nfdSummary = `Khách hàng gửi thông tin ${mark.normalize('NFD')} cho bộ phận kế toán.`;
      const info = detectRedactionMarks([nfdSummary]);
      expect(info.hasRedactionMarks).toBe(true);
      expect(info.kinds).toContain(kind);
      expect(info.marks).toContain(mark);
    }

    const pack = buildSmartSharePack({
      role: 'owner',
      results: makeResults({
        published: {
          ...makeResults().published!,
          summary: `Khách gửi ${REDACTION_MARK_BY_KIND.phone} và ${REDACTION_MARK_BY_KIND.email} cần kiểm tra.`,
        },
      }),
      format: 'client_safe',
      locale: 'vi',
      title: 'Họp khách hàng',
    });
    expect(pack.ok).toBe(true);
    if (pack.ok) {
      expect(pack.redaction.hasRedactionMarks).toBe(true);
      expect(pack.redaction.kinds).toEqual(expect.arrayContaining(['phone', 'email']));
    }
  });

  it('extracts deduplicated audience chips, merges party alreadySent by ID, and omits fallback labels from greetings', () => {
    const links: MeetingLink[] = [
      {
        id: '11111111-0000-4000-8000-000000000001',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        label: 'Công ty Minh Anh',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: '11111111-0000-4000-8000-000000000002',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        label: null,
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: '11111111-0000-4000-8000-000000000003',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_ID,
        label: null,
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: '11111111-0000-4000-8000-000000000004',
        meetingId: MEETING_ID,
        kind: 'calendar_event',
        targetId: CAL_ID,
        label: 'Lịch họp tuần',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
    ];

    const followupRecipients: FollowupRecipient[] = [
      {
        kind: 'party',
        id: PARTY_ID,
        name: 'Công ty Minh Anh',
        email: 'lan@example.org',
        alreadySent: true,
        external: true,
      },
      {
        kind: 'attendee',
        id: USER_AN,
        name: 'Nguyễn Văn An',
        email: 'an@example.com',
        alreadySent: false,
        external: false,
      },
    ];

    const chips = extractSmartShareAudiences({
      links,
      readers: [USER_AN, USER_BINH],
      orgMembers: MEMBERS,
      followupRecipients,
      locale: 'vi',
    });

    // Calendar event excluded; identical-name party recipient merges onto linked party chip preserving alreadySent + email;
    // An deduplicated across followup + readers.
    expect(chips.map((c) => c.kind)).toEqual([
      'party',
      'deal',
      'project',
      'followup_internal',
      'reader',
    ]);
    const partyChip = chips.find((c) => c.kind === 'party');
    expect(partyChip?.label).toBe('Công ty Minh Anh');
    expect(partyChip?.alreadySent).toBe(true);
    expect(partyChip?.secondaryLabel).toBe('lan@example.org');
    expect(chips.find((c) => c.kind === 'deal')?.isFallbackLabel).toBe(true);
    expect(chips.find((c) => c.kind === 'project')?.isFallbackLabel).toBe(true);
    expect(chips.find((c) => c.kind === 'reader')?.label).toBe('Trần Thị Bình');
    expect(recommendSmartShareFormat(chips)).toBe('client_safe');
    expect(recommendSmartShareFormat(chips.filter((c) => c.category === 'internal'))).toBe('internal_team');

    // Selecting an unresolved fallback chip OR a resolved deal/project chip must NEVER expose
    // fallback labels or internal deal/project titles in customer greetings (`client_safe`, `zalo_quick`, `followup_email`).
    const dealChip = chips.find((c) => c.kind === 'deal')!;
    const resolvedDealChip = { ...dealChip, label: 'Gói ERP Q1 (Công ty Minh Anh)', isFallbackLabel: undefined };
    const resolvedProjectChip = {
      ...chips.find((c) => c.kind === 'project')!,
      label: 'Dự án nội bộ Phoenix',
      isFallbackLabel: undefined,
    };
    for (const fmt of ['client_safe', 'zalo_quick', 'followup_email'] as const) {
      const greetingPack = buildSmartSharePack({
        role: 'owner',
        results: makeResults(),
        format: fmt,
        locale: 'vi',
        title: 'Họp triển khai',
        selectedAudiences: [dealChip, resolvedDealChip, resolvedProjectChip],
      });
      expect(greetingPack.ok).toBe(true);
      if (greetingPack.ok) {
        expect(greetingPack.text).not.toContain('Cơ hội liên kết');
        expect(greetingPack.text).not.toContain('Gói ERP Q1');
        expect(greetingPack.text).not.toContain('Dự án nội bộ Phoenix');
      }
    }
  });

  it('builds a Vy-only polish prompt that scrubs PII and never leaks drafts', () => {
    const pack = buildSmartSharePack({
      role: 'owner',
      results: makeResults({
        published: {
          ...makeResults().published!,
          summary: 'Trao đổi với lan@example.org qua 0912 345 678 về dự án https://internal.example.com/doc và portal.example.com',
        },
      }),
      format: 'internal_team',
      locale: 'vi',
      title: 'Họp dự án',
      orgMembers: MEMBERS,
    });
    expect(pack.ok).toBe(true);
    if (!pack.ok) return;

    const prompt = buildSmartShareVyPolishPrompt({ pack, title: 'Họp dự án', locale: 'vi' });
    expect(prompt).not.toContain('lan@example.org');
    expect(prompt).not.toContain('0912 345 678');
    expect(prompt).not.toContain('https://internal.example.com/doc');
    expect(prompt).not.toContain('portal.example.com');
    expect(prompt).not.toContain('SECRET_DRAFT_SUMMARY');
    expect(prompt).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/);

    // Very long published minutes stay strictly below the 32,768 UTF-8 byte coworker chat ceiling.
    const hugePack = buildSmartSharePack({
      role: 'owner',
      results: makeResults({
        published: {
          ...makeResults().published!,
          summary: 'Biên bản họp tổng kết quý với rất nhiều đầu mục chi tiết cần rà soát. '.repeat(600),
        },
      }),
      format: 'internal_team',
      locale: 'vi',
      title: 'Họp tổng kết dự án lớn',
    });
    expect(hugePack.ok).toBe(true);
    if (hugePack.ok) {
      const hugePrompt = buildSmartShareVyPolishPrompt({
        pack: hugePack,
        title: 'Họp tổng kết dự án lớn',
        locale: 'vi',
      });
      expect(new TextEncoder().encode(hugePrompt).byteLength).toBeLessThan(32_768);
      expect(hugePrompt).toBe(hugePrompt.toWellFormed());
    }
  });

  it('preserves SPDX header, zero em/en dashes, and Vy-only copy invariants', () => {
    const libSrc = readFileSync(join(import.meta.dirname, '../src/lib/meeting-smart-share.ts'), 'utf8');
    const cardSrc = readFileSync(join(import.meta.dirname, '../src/components/meeting-smart-share-card.tsx'), 'utf8');
    for (const src of [libSrc, cardSrc]) {
      expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toMatch(/[\u2013\u2014]/);
      expect(src).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }
    expect(JSON.stringify(getSmartShareCopy('vi'))).not.toMatch(/[\u2013\u2014]/);
    expect(JSON.stringify(getSmartShareCopy('en'))).not.toMatch(/[\u2013\u2014]/);
  });
});
