// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static hygiene tests for Mobile Smart Post-Meeting Share & Audience Suggestions (Issue #12525).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  type MeetingActionItem,
  type MeetingResults,
  type OrgMemberSummary,
  type ResolvedMeetingLink,
} from '../src/screens/meetings/model.ts';
import {
  MEETING_ZALO_DRAFT_MAX,
  MOBILE_SMART_SHARE_FORMATS,
  buildMobileSmartSharePack,
  buildMobileSmartShareScope,
  canShowMobileSmartShare,
  detectMobileRedactionMarks,
  extractMobileSmartShareAudiences,
  filterMobilePublishedShareItems,
  getMobileSmartShareCopy,
  isMobileSmartShareSessionValid,
  isStrictSmartShareUserMatch,
  recommendMobileSmartShareFormat,
  scrubMobileExternalShareText,
} from '../src/screens/meetings/smart-share-model.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012525';
const USER_AN = '11111111-1111-4111-8111-111111111111';
const USER_BINH = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '33333333-3333-4333-8333-333333333333';
const DEAL_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';

const ORG_MEMBERS = [
  { userId: USER_AN, displayName: 'Nguyễn Văn An', email: 'an@example.com' },
  { userId: USER_BINH, displayName: 'Trần Thị Bình', email: 'binh@example.com' },
] as unknown as OrgMemberSummary[];

function makeItem(over: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng dự thảo',
    who: 'An',
    whoUserId: USER_AN,
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    transcriptSeconds: 15,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  } as unknown as MeetingActionItem;
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'SECRET_MOBILE_DRAFT_SUMMARY',
      decisions: ['SECRET_MOBILE_DRAFT_DECISION'],
      tainted: true,
    },
    published: {
      id: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
      feature: 'meetings.summary',
      stage: 'published',
      summary: 'Chốt triển khai giai đoạn 1 vào đầu tháng 1.',
      decisions: ['Ký biên bản nghiệm thu trước 30/12'],
      tainted: false,
    },
    items: [
      makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', stage: 'published', status: 'accepted', tainted: false }),
      makeItem({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', stage: 'draft', title: 'SECRET_DRAFT_ITEM' }),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        stage: 'published',
        title: 'SECRET_TAINTED_ITEM',
        tainted: true,
      }),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        stage: 'published',
        status: 'dismissed',
        title: 'SECRET_DISMISSED_ITEM',
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  } as unknown as MeetingResults;
}

describe('Mobile smart-share-model ADR-0047 & formatting', () => {
  it('enforces viewer, unpublished, and tainted gates fail-closed', () => {
    expect(canShowMobileSmartShare({ role: 'viewer', results: makeResults() })).toEqual({
      allowed: false,
      reason: 'viewer',
    });
    expect(canShowMobileSmartShare({ role: null, results: makeResults() })).toEqual({
      allowed: false,
      reason: 'viewer',
    });
    expect(canShowMobileSmartShare({ role: 'owner', results: makeResults({ published: null }) })).toEqual({
      allowed: false,
      reason: 'unpublished',
    });
    expect(
      canShowMobileSmartShare({
        role: 'member',
        results: makeResults({ published: { ...makeResults().published!, tainted: true } }),
      }),
    ).toEqual({
      allowed: false,
      reason: 'tainted',
    });
  });

  it('filters action items strictly and excludes draft/tainted/dismissed across all 4 VI/EN formats', () => {
    const results = makeResults();
    expect(filterMobilePublishedShareItems(results.items)).toHaveLength(1);

    for (const locale of ['vi', 'en'] as const) {
      for (const format of MOBILE_SMART_SHARE_FORMATS) {
        const pack = buildMobileSmartSharePack({
          role: 'member',
          results,
          format,
          locale,
          title: 'Họp triển khai dự án',
          heldAtLabel: '24/12/2026',
          orgMembers: ORG_MEMBERS,
        });
        expect(pack.ok).toBe(true);
        if (!pack.ok) continue;
        expect(pack.text).not.toContain('SECRET_MOBILE_DRAFT_SUMMARY');
        expect(pack.text).not.toContain('SECRET_MOBILE_DRAFT_DECISION');
        expect(pack.text).not.toContain('SECRET_DRAFT_ITEM');
        expect(pack.text).not.toContain('SECRET_TAINTED_ITEM');
        expect(pack.text).not.toContain('SECRET_DISMISSED_ITEM');
        expect(pack.text).toContain('Gửi hợp đồng dự thảo');
      }
    }
  });

  it('scrubs PII, URLs, phones (incl. dotted +84 and adjacent numbers), emails, UUIDs, spelled-out/spaced IDs, and long dashes while keeping valid amounts, dates, and headcounts', () => {
    const raw =
      'Gửi tới khach@example.net, https://files.example.com/a?ticket=1, www.site.vn/b, portal.example.com, zalo.me/g/abc, ' +
      '/api/meetings/x/audio?ticket=2, +84 912 345 678, +84.912.345.678 đã đổi, +84 (0)912 345 678, (+84) 912 345 678, (+84)912345678, (84) 912 345 678, +84 91 234 56 78, +84 9 1234 5678, 84912345678, 0912-345-678, ' +
      '+33 6 12 34 56 78, +49 30 12 34 56 78, 09 1234 5678, 028 38256789, 024 38256789, 091 2345678, 090 123 45 67, 0912\u00a0345\u00a0678, 11111111-1111-4111-8111-111111111111, ' +
      '0912 345 678\n0987 654 321 và 0901 234 567 0999 888 777\n0912 345 678\n15 người tham dự, ' +
      'CCCD: 079\u00a0123\u00a0456\u00a0789, CMND 012.345.678, STK 190.345.678 được dùng, STK 190.345.679 để chuyển, STK Vietcombank 1234567890, số tài khoản 19001234567, mã số thuế là 3701234567, căn cước công dân: 001095012345 \u2014 ' +
      'Gửi MST, thanh toán 50.000.000 đồng; gửi CCCD cọc 20.000.000đ; gửi CMND phí 10.000.000 VND, ' +
      'Doanh thu +500.000.000đ, họp ngày 05-01-2026 14:00, giao TP.HCM/Hà Nội 1.500.000/tháng';
    const clean = scrubMobileExternalShareText(raw);
    expect(clean).not.toMatch(
      /khach@example\.net|https:\/\/|www\.|portal\.example\.com|zalo\.me|\/api\/|912 345 678|912345678|912\.345\.678|\(0\)912|91 234 56 78|56 78|9 1234 5678|84912345678|\+33|\+49|09 1234 5678|0912-345-678|028 38256789|024 38256789|091 2345678|090 123 45 67|0987 654 321|0901 234 567|0999 888 777|11111111-1111|079|012\.345\.678|190\.345\.678|190\.345\.679|1234567890|19001234567|3701234567|001095012345|[\u2013\u2014]/,
    );
    expect(clean).toContain('đã đổi');
    expect(clean).toContain('được dùng');
    expect(clean).toContain('để chuyển');
    expect(clean).toContain('50.000.000 đồng');
    expect(clean).toContain('20.000.000đ');
    expect(clean).toContain('10.000.000 VND');
    expect(clean).toContain('15 người tham dự');
    expect(clean).toContain('+500.000.000đ');
    expect(clean).toContain('05-01-2026 14:00');
    expect(clean).toContain('TP.HCM/Hà Nội');
    expect(clean).toContain('1.500.000/tháng');
  });

  it('preserves ISO due dates and REDACTION_MARK_BY_KIND markers on action items mentioning STK/MST/CCCD', () => {
    const results = makeResults({
      items: [
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa91',
          title: 'Gửi STK cho khách',
          who: 'An',
          whoUserId: null,
          whenDate: '2026-12-26',
        }),
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa92',
          title: `Gửi ${REDACTION_MARK_BY_KIND.national_id} bổ sung MST`,
          who: 'Bình',
          whoUserId: null,
          whenDate: '2026-12-27',
        }),
      ],
    });

    for (const format of ['client_safe', 'zalo_quick'] as const) {
      const pack = buildMobileSmartSharePack({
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

  it('never leaks staff email in followup_email and omits email-only/deal/project/fallback chips from customer greetings', () => {
    const emailPack = buildMobileSmartSharePack({
      role: 'member',
      results: makeResults(),
      format: 'followup_email',
      locale: 'vi',
      title: 'Họp triển khai dự án',
      orgMembers: [{ userId: USER_AN, displayName: null, email: 'staff-only@example.com' } as unknown as OrgMemberSummary],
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
    expect(emailPack.ok).toBe(true);
    if (emailPack.ok) {
      expect(emailPack.text).not.toContain('staff-only@example.com');
      expect(emailPack.text).not.toContain('binh@example.com');
      expect(emailPack.text).toContain('An');
    }

    const dealAndProjectChips = extractMobileSmartShareAudiences({
      links: [
        {
          id: 'l-deal-fallback',
          meetingId: MEETING_ID,
          kind: 'deal',
          targetId: DEAL_ID,
          displayName: '',
          createdBy: USER_AN,
          createdAt: '2026-12-24T08:00:00.000Z',
        },
        {
          id: 'l-deal-named',
          meetingId: MEETING_ID,
          kind: 'deal',
          targetId: '66666666-6666-4666-8666-666666666666',
          displayName: 'Gói ERP Q1 (Công ty Minh Anh)',
          createdBy: USER_AN,
          createdAt: '2026-12-24T08:00:00.000Z',
        },
        {
          id: 'l-project-named',
          meetingId: MEETING_ID,
          kind: 'project',
          targetId: PROJECT_ID,
          displayName: 'Dự án nội bộ Phoenix',
          createdBy: USER_AN,
          createdAt: '2026-12-24T08:00:00.000Z',
        },
      ],
      locale: 'vi',
    });
    expect(dealAndProjectChips[0]?.isFallbackLabel).toBe(true);
    for (const fmt of ['client_safe', 'zalo_quick', 'followup_email'] as const) {
      const greetingPack = buildMobileSmartSharePack({
        role: 'owner',
        results: makeResults(),
        format: fmt,
        locale: 'vi',
        title: 'Họp khách hàng',
        selectedAudiences: dealAndProjectChips,
      });
      expect(greetingPack.ok).toBe(true);
      if (greetingPack.ok) {
        expect(greetingPack.text).not.toContain('Cơ hội liên kết');
        expect(greetingPack.text).not.toContain('Gói ERP Q1');
        expect(greetingPack.text).not.toContain('Dự án nội bộ Phoenix');
      }
    }
  });

  it('enforces zalo_quick <= MEETING_ZALO_DRAFT_MAX (2000 chars) safely on surrogate pairs', () => {
    expect(MEETING_ZALO_DRAFT_MAX).toBe(2000);
    const pack = buildMobileSmartSharePack({
      role: 'owner',
      results: makeResults({
        published: {
          ...makeResults().published!,
          summary: 'Tóm tắt dài gửi khách hàng Zalo 🎉 '.repeat(90),
        },
      }),
      format: 'zalo_quick',
      locale: 'vi',
      title: 'Họp khách hàng',
    });
    expect(pack.ok).toBe(true);
    if (!pack.ok) return;
    expect(pack.truncated).toBe(true);
    expect(pack.charCount).toBeLessThanOrEqual(2000);
    expect(pack.text.length).toBeLessThanOrEqual(2000);
    expect(pack.text).toBe(pack.text.toWellFormed());
  });

  it('detects REDACTION_MARK_BY_KIND markers and extracts audiences from links + readers', () => {
    const info = detectMobileRedactionMarks([`Liên hệ ${REDACTION_MARK_BY_KIND.email} và ${REDACTION_MARK_BY_KIND.bank_account}`]);
    expect(info.hasRedactionMarks).toBe(true);
    expect(info.kinds).toEqual(expect.arrayContaining(['email', 'bank_account']));

    const links: ResolvedMeetingLink[] = [
      {
        id: 'l1',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        displayName: 'Công ty Minh Anh',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: 'l2',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        displayName: 'Gói ERP Q1',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: 'l3',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_ID,
        displayName: 'Triển khai ERP',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
    ];
    const chips = extractMobileSmartShareAudiences({
      links,
      readers: [USER_AN, USER_BINH],
      orgMembers: ORG_MEMBERS,
      locale: 'vi',
    });
    expect(chips.map((c) => c.kind)).toEqual(['party', 'deal', 'project', 'reader', 'reader']);
    expect(recommendMobileSmartShareFormat(chips)).toBe('client_safe');
    expect(recommendMobileSmartShareFormat(chips.filter((c) => c.category === 'internal'))).toBe('internal_team');
  });

  it('fences scope, userId, and epoch fail-closed', () => {
    expect(buildMobileSmartShareScope('https://a', 'org:1', 'u1', 'm1')).not.toBe(
      buildMobileSmartShareScope('https://a', 'org', '1:u1', 'm1'),
    );
    expect(isStrictSmartShareUserMatch(null, USER_AN)).toBe(false);
    expect(isStrictSmartShareUserMatch(USER_AN.toUpperCase(), ` ${USER_AN} `)).toBe(true);

    const scope = buildMobileSmartShareScope('https://api.test', 'acme', USER_AN, MEETING_ID);
    expect(
      isMobileSmartShareSessionValid({
        activeScope: scope,
        currentScope: scope,
        startEpoch: 3,
        currentEpoch: 3,
        sessionStatus: 'active',
        sessionReadOnly: false,
        sessionServerUrl: 'https://api.test',
        sessionOrgSlug: 'acme',
        boundUserId: USER_AN,
        serverUrl: 'https://api.test',
        orgSlug: 'acme',
        userId: USER_AN,
      }),
    ).toBe(true);

    // Epoch bump invalidates session immediately.
    expect(
      isMobileSmartShareSessionValid({
        activeScope: scope,
        currentScope: scope,
        startEpoch: 3,
        currentEpoch: 4,
        sessionStatus: 'active',
        sessionReadOnly: false,
        sessionServerUrl: 'https://api.test',
        sessionOrgSlug: 'acme',
        boundUserId: USER_AN,
        serverUrl: 'https://api.test',
        orgSlug: 'acme',
        userId: USER_AN,
      }),
    ).toBe(false);
  });

  it('enforces Hermes-safe regexes, SPDX headers, zero kernel-contract imports, zero dashes, and zero console.*', () => {
    const modelSrc = readFileSync(
      join(import.meta.dirname, '../src/screens/meetings/smart-share-model.ts'),
      'utf8',
    );
    const cardSrc = readFileSync(
      join(import.meta.dirname, '../src/screens/meetings/SmartShareAudienceCard.tsx'),
      'utf8',
    );
    for (const src of [modelSrc, cardSrc]) {
      expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      for (const forbidden of ['\\p{', '\\P{', '(?<=', '(?<!', '@ludy/kernel-contract']) {
        expect(src).not.toContain(forbidden);
      }
      expect(src).not.toMatch(/[\u2013\u2014]/);
      expect(src).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
      expect(src).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty)\b/);
    }
    expect(JSON.stringify(getMobileSmartShareCopy('vi'))).not.toMatch(/[\u2013\u2014]/);
    expect(JSON.stringify(getMobileSmartShareCopy('en'))).not.toMatch(/[\u2013\u2014]/);
  });
});
