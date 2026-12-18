// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3s (#9718, Refs #4889):
// 1-Tap Zalo / Group Chat Recap modal, deterministic AI-off formatting (zero UUID leaks,
// contact-detail & redaction guards, unreviewed AI-taint blocking), lazy optional Vy recap
// (`meetings.chatRecap.status` + `meetings.chatRecap.write`), React Query org/meeting isolation,
// and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  loadMeetingChatRecapStatus,
  writeMeetingChatRecap,
} from '../src/screens/meetings/actions.ts';
import {
  buildChatRecapWriteInput,
  buildDeterministicChatRecap,
  canOpenMeetingChatRecap,
  canRequestVyChatRecap,
  CHAT_RECAP_LINE_MAX,
  CHAT_RECAP_LINES_MAX,
  CHAT_RECAP_SHORT_LINES_MAX,
  chatRecapBlockedReasonKey,
  chatRecapRunErrorCodeKey,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  hasRedactedPublishedRecapText,
  invalidateMeetingQueriesAfterRedaction,
  REDACTION_MARK_BY_KIND,
  resolveChatRecapAssignee,
  safeMeetingErrorKey,
  sanitizeChatRecapAnswer,
  sanitizeChatRecapStatus,
  type MeetingActionItem,
  type MeetingResults,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const USER_3 = '00000000-0000-4000-8000-000000000103';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';
const ITEM_3 = '00000000-0000-4000-8000-000000000403';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: 'Thanh Bình', email: 'binh@example.com', role: 'member' },
  { userId: USER_3, displayName: '   ', email: 'secret@example.com', role: 'member' },
];

function makeActionItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    stage: 'published',
    status: 'suggested',
    title: 'Gửi báo giá cập nhật cho khách hàng',
    who: 'Minh An',
    whoUserId: USER_1,
    when: 'thứ Sáu',
    whenDate: '2026-12-25',
    transcriptSeconds: 120,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

function makePublishedResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt tiến độ giao hàng tháng 12 và thống nhất mức giá 25.000.000 VND.',
      decisions: ['Chốt gói triển khai chuẩn với ngân sách 1.500.000đ/tháng.'],
      tainted: false,
    },
    items: [makeActionItem()],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeDomainError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    ...(retryAfterSeconds !== undefined ? { data: { retryAfterSeconds } } : {}),
  });
}

describe('Slice 3s - Deterministic AI-off Zalo / Group Chat recap formatting', () => {
  it('formats a clean Vietnamese recap with title, summary, decisions, open items, resolved assignees, and zero em dashes', () => {
    const recap = buildDeterministicChatRecap({
      title: 'Họp chốt đơn tháng 12',
      heldAtLabel: '18/12/2026',
      results: makePublishedResults({
        items: [
          makeActionItem({
            id: ITEM_1,
            title: 'Gửi hợp đồng bản cuối',
            who: '',
            whoUserId: USER_2,
            whenDate: '2026-12-25',
          }),
          makeActionItem({
            id: ITEM_2,
            status: 'dismissed',
            title: 'Việc đã hủy không được hiện',
          }),
          makeActionItem({
            id: ITEM_3,
            stage: 'draft',
            title: 'Việc bản nháp không được hiện',
          }),
        ],
      }),
      orgMembers: ORG_MEMBERS,
      locale: 'vi',
    });

    expect(recap.ready).toBe(true);
    expect(recap.notReadyReason).toBeNull();
    expect(recap.text).toContain('Họp chốt đơn tháng 12 (18/12/2026)');
    expect(recap.text).toContain('Tóm tắt: Chốt tiến độ giao hàng tháng 12 và thống nhất mức giá 25.000.000 VND.');
    expect(recap.text).toContain('• Chốt gói triển khai chuẩn với ngân sách 1.500.000đ/tháng.');
    expect(recap.text).toContain('• Gửi hợp đồng bản cuối (Thanh Bình,');
    expect(recap.text).not.toContain('Việc đã hủy');
    expect(recap.text).not.toContain('Việc bản nháp');
    expect(recap.text).not.toContain('—');
    expect(UUID_RE.test(recap.text)).toBe(false);
    expect(recap.shownBulletCount).toBe(2);
    expect(recap.totalBulletCount).toBe(2);
  });

  it('never leaks raw UUIDs or member emails when resolving assignees or formatting text', () => {
    expect(
      resolveChatRecapAssignee({ who: USER_1, whoUserId: null }, ORG_MEMBERS),
    ).toBeNull();
    expect(
      resolveChatRecapAssignee({ who: 'an@example.com', whoUserId: null }, ORG_MEMBERS),
    ).toBeNull();
    expect(
      resolveChatRecapAssignee({ who: '', whoUserId: USER_3 }, ORG_MEMBERS),
    ).toBeNull();
    expect(
      resolveChatRecapAssignee({ who: '', whoUserId: USER_1 }, ORG_MEMBERS),
    ).toBe('Minh An');

    const recap = buildDeterministicChatRecap({
      title: `Họp dự án ${MEETING_1}`,
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: `Theo dõi mã ${USER_1} trong tuần này.`,
          decisions: [`Chốt phụ trách ${USER_2} thực hiện.`],
          tainted: false,
        },
        items: [
          makeActionItem({
            id: ITEM_1,
            title: `Kiểm tra mục ${ITEM_2}`,
            who: USER_3,
            whoUserId: USER_3,
            when: '',
            whenDate: null,
          }),
        ],
      }),
      orgMembers: ORG_MEMBERS,
      locale: 'en',
    });

    expect(recap.ready).toBe(true);
    expect(UUID_RE.test(recap.text)).toBe(false);
    expect(recap.text).not.toContain('secret@example.com');
    expect(recap.text).toContain('Summary:');
  });

  it('omits contact details and contact_in_title items while keeping dates and currency amounts', () => {
    const recap = buildDeterministicChatRecap({
      title: 'Họp bán hàng',
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: 'Chốt giá 10.000.000đ và giao trước 2026-12-28.',
          decisions: [
            'Gọi khách 0912 345 678 để xác nhận.',
            'Gọi Zalo 0912/345/678 ngay hôm nay.',
            'Nhắn 0912,345,678 khi giao hàng.',
            'Liên hệ 0912_345_678 phòng kinh doanh.',
            'Số bàn 0912\u2013345\u2013678 giờ hành chính.',
            'Số ẩn ký tự 0912\u200b345\u200b678 không được lọt.',
            'Số giả tiền 849.012.345đ không được lọt.',
            'Tổng đài 1900.123.456đ không được lọt.',
            'Xem tài liệu tại https://example.com/private',
            'Áp dụng chiết khấu 5% cho đơn từ 2026-12-20.',
          ],
          tainted: false,
        },
        items: [
          makeActionItem({
            id: ITEM_1,
            title: 'Liên hệ khach@example.com gửi hóa đơn',
            flags: ['contact_in_title'],
          }),
          makeActionItem({
            id: ITEM_2,
            title: 'Chuẩn bị hàng xuất kho đợt 2',
            who: 'Minh An',
            whoUserId: USER_1,
            whenDate: '2026-12-25',
          }),
        ],
      }),
      orgMembers: ORG_MEMBERS,
      locale: 'vi',
    });

    expect(recap.ready).toBe(true);
    expect(recap.omittedContactCount).toBe(10);
    expect(recap.text).not.toContain('0912');
    expect(recap.text).not.toContain('849.012.345');
    expect(recap.text).not.toContain('1900.123.456');
    expect(recap.text).not.toContain('https://example.com');
    expect(recap.text).not.toContain('khach@example.com');
    expect(recap.text).toContain('10.000.000đ');
    expect(recap.text).toContain('2026-12-20');
    expect(recap.text).toContain('Chuẩn bị hàng xuất kho đợt 2');
  });

  it('enforces full vs shorter bullet caps, collapses newlines, and truncates long lines cleanly', () => {
    const manyDecisions = Array.from({ length: 8 }, (_, idx) => `Quyết định số ${idx + 1}\n  chi tiết ${'a'.repeat(300)}`);
    const full = buildDeterministicChatRecap({
      title: 'Họp tuần\nnhiều mục',
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: `Tóm tắt\n  dài — ${'x'.repeat(300)}`,
          decisions: manyDecisions,
          tainted: false,
        },
        items: [],
      }),
      locale: 'vi',
      shorter: false,
    });

    expect(full.ready).toBe(true);
    expect(full.shownBulletCount).toBe(CHAT_RECAP_LINES_MAX);
    expect(full.totalBulletCount).toBe(8);
    expect(full.text).not.toContain('—');
    for (const line of full.lines) {
      expect(Array.from(line).length).toBeLessThanOrEqual(CHAT_RECAP_LINE_MAX);
      expect(line).not.toContain('\n');
    }

    const shorter = buildDeterministicChatRecap({
      title: 'Họp tuần',
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: `Tóm tắt dài ${'x'.repeat(240)}`,
          decisions: manyDecisions,
          tainted: false,
        },
        items: [],
      }),
      locale: 'vi',
      shorter: true,
    });

    expect(shorter.ready).toBe(true);
    expect(shorter.shownBulletCount).toBe(CHAT_RECAP_SHORT_LINES_MAX);
    expect(shorter.totalBulletCount).toBe(8);
    expect(Array.from(shorter.lines[1] ?? '').length).toBeLessThanOrEqual(140);
  });

  it('handles summary-only and empty published minutes cleanly', () => {
    const summaryOnly = buildDeterministicChatRecap({
      title: 'Họp nhanh',
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: 'Thống nhất lịch trực Tết.',
          decisions: [],
          tainted: false,
        },
        items: [],
      }),
      locale: 'vi',
    });
    expect(summaryOnly.ready).toBe(true);
    expect(summaryOnly.lines).toEqual(['Họp nhanh', 'Tóm tắt: Thống nhất lịch trực Tết.']);

    const empty = buildDeterministicChatRecap({
      title: 'Họp trống',
      results: makePublishedResults({
        published: {
          id: RESULT_1,
          feature: 'manual',
          stage: 'published',
          summary: '   ',
          decisions: ['  '],
          tainted: false,
        },
        items: [],
      }),
      locale: 'vi',
    });
    expect(empty.ready).toBe(false);
    expect(empty.notReadyReason).toBe('empty');
    expect(empty.text).toBe('');
  });
});

describe('Slice 3s - Eligibility, unreviewed AI-taint, redaction, and Vy skip guards', () => {
  it('blocks unpublished drafts, unreviewed AI-tainted drafts/published rows, and redacted minutes', () => {
    const unpublishedNoDraft: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: false,
      draft: null,
      published: null,
      items: [],
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };
    expect(buildDeterministicChatRecap({ title: 'A', results: unpublishedNoDraft, locale: 'vi' }).notReadyReason).toBe('not_published');

    const unreviewedDraft: MeetingResults = {
      meetingId: MEETING_1,
      isRecorder: true,
      draft: {
        id: RESULT_1,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Bản nháp AI chưa duyệt.',
        decisions: ['Quyết định nháp'],
        tainted: true,
      },
      published: null,
      items: [],
      transcriptDraft: 2,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };
    expect(buildDeterministicChatRecap({ title: 'A', results: unreviewedDraft, locale: 'vi' }).notReadyReason).toBe('unreviewed_tainted');
    expect(
      canOpenMeetingChatRecap({
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        resultsRestricted: false,
        results: unreviewedDraft,
      }),
    ).toBe(false);

    const taintedPublished = makePublishedResults({
      published: {
        id: RESULT_1,
        feature: 'meetings.summary',
        stage: 'published',
        summary: 'Tóm tắt AI chưa rà soát.',
        decisions: ['Quyết định'],
        tainted: true,
      },
    });
    expect(buildDeterministicChatRecap({ title: 'A', results: taintedPublished, locale: 'vi' }).notReadyReason).toBe('unreviewed_tainted');
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: taintedPublished,
      }),
    ).toBe(false);

    const redactedResults = makePublishedResults({
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: 'Tóm tắt bình thường.',
        decisions: [`Khách hàng ${REDACTION_MARK_BY_KIND.phone} xác nhận đơn.`],
        tainted: false,
      },
    });
    expect(hasRedactedPublishedRecapText(redactedResults)).toBe(true);
    expect(buildDeterministicChatRecap({ title: 'A', results: redactedResults, locale: 'vi' }).notReadyReason).toBe('redacted');
    expect(
      canOpenMeetingChatRecap({
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        resultsRestricted: false,
        results: redactedResults,
      }),
    ).toBe(false);
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: redactedResults,
      }),
    ).toBe(false);
  });

  it('omits unreviewed tainted published action items and blocks when only tainted items remain', () => {
    const onlyTaintedItem = makePublishedResults({
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: '',
        decisions: [],
        tainted: false,
      },
      items: [makeActionItem({ tainted: true })],
    });
    const out = buildDeterministicChatRecap({ title: 'Họp', results: onlyTaintedItem, locale: 'vi' });
    expect(out.ready).toBe(false);
    expect(out.notReadyReason).toBe('unreviewed_tainted');
    expect(out.omittedTaintedItemCount).toBe(1);
  });

  it('enforces AI-off, offline, viewer, revoked, and summary-only skip guards for Vy chatRecap', () => {
    const published = makePublishedResults();
    expect(
      canOpenMeetingChatRecap({
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(true);
    expect(
      canRequestVyChatRecap({
        role: 'member',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(true);

    // AI off
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: false,
        isReadOnly: false,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(false);
    // Offline
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: true,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(false);
    // Viewer (deterministic allowed, Vy RPC blocked)
    expect(
      canRequestVyChatRecap({
        role: 'viewer',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(false);
    // Revoked session
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: false,
        accessRevoked: true,
        resultsRestricted: false,
        results: published,
      }),
    ).toBe(false);
    // Summary-only meeting: deterministic works, Vy status RPC skipped
    const summaryOnly = makePublishedResults({
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: 'Chỉ có tóm tắt chung.',
        decisions: [],
        tainted: false,
      },
      items: [],
    });
    expect(
      canOpenMeetingChatRecap({
        isModuleDisabled: false,
        isNotFound: false,
        isAuthError: false,
        resultsRestricted: false,
        results: summaryOnly,
      }),
    ).toBe(true);
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: summaryOnly,
      }),
    ).toBe(false);

    // Item whose who/when contains contact detail: skip Vy status RPC matching backend recapSource
    const onlyContactWhoItem = makePublishedResults({
      published: {
        id: RESULT_1,
        feature: 'manual',
        stage: 'published',
        summary: 'Tóm tắt ngắn.',
        decisions: [],
        tainted: false,
      },
      items: [
        makeActionItem({
          id: ITEM_1,
          title: 'Xác nhận đơn hàng',
          who: '0912 345 678',
          whoUserId: null,
        }),
      ],
    });
    expect(
      canRequestVyChatRecap({
        role: 'owner',
        aiEnabled: true,
        isReadOnly: false,
        resultsRestricted: false,
        results: onlyContactWhoItem,
      }),
    ).toBe(false);
  });
});

describe('Slice 3s - RPC wrappers, sanitizers, and error mapping', () => {
  it('skips chatRecap.status RPC completely when AI is off, offline, viewer, or revoked', async () => {
    let calls = 0;
    const client = {
      meetings: {
        chatRecap: {
          status: async () => {
            calls += 1;
            throw new Error('should not be called');
          },
          write: async () => {
            calls += 1;
            throw new Error('should not be called');
          },
        },
      },
    } as unknown as LudyClient;

    const aiOffStatus = await loadMeetingChatRecapStatus(
      { client },
      { meetingId: MEETING_1, role: 'owner', aiEnabled: false },
    );
    expect(aiOffStatus).toEqual({
      ok: true,
      value: {
        meetingId: MEETING_1,
        ready: false,
        notReadyReason: null,
        lines: [],
        shortLines: [],
        total: 0,
        available: false,
        reason: 'off',
        estimate: null,
      },
    });

    expect(
      await loadMeetingChatRecapStatus(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadMeetingChatRecapStatus(
        { client },
        { meetingId: MEETING_1, role: 'viewer', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingChatRecapStatus(
        { client },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: true, accessRevoked: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await loadMeetingChatRecapStatus(
        { client },
        { meetingId: 'not-a-uuid', role: 'owner', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      await writeMeetingChatRecap(
        { client },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: false },
      ),
    ).toEqual({ ok: false, reason: 'chat-recap-off' });
    expect(
      await writeMeetingChatRecap(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await writeMeetingChatRecap(
        { client },
        { meetingId: MEETING_1, role: 'viewer', aiEnabled: true },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await writeMeetingChatRecap(
        { client },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: true, accessRevoked: true },
      ),
    ).toEqual({ ok: false, reason: 'auth' });

    expect(calls).toBe(0);
  });

  it('calls chatRecap.status and chatRecap.write cleanly and maps domain errors safely', async () => {
    let lastWriteInput: unknown = null;
    const client = {
      meetings: {
        chatRecap: {
          status: async () => ({
            meetingId: MEETING_1,
            ready: true,
            notReadyReason: null,
            lines: ['• Chốt báo giá mới'],
            shortLines: ['• Chốt báo giá mới'],
            total: 1,
            available: true,
            reason: null,
            estimate: { inputTokens: 1500, outputTokens: 300, cost: '12.50' },
          }),
          write: async (input: unknown) => {
            lastWriteInput = input;
            return {
              state: 'written',
              errorCode: null,
              lines: ['• Đã chốt báo giá mới'],
              total: 1,
              dropped: 0,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const status = await loadMeetingChatRecapStatus(
      { client },
      { meetingId: MEETING_1, role: 'member', aiEnabled: true },
    );
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.value.ready).toBe(true);
      expect(status.value.available).toBe(true);
      expect(status.value.estimate).toEqual({ inputTokens: 1500, outputTokens: 300, cost: '12.50' });
    }

    const written = await writeMeetingChatRecap(
      { client },
      { meetingId: MEETING_1, shorter: true, role: 'member', aiEnabled: true },
    );
    expect(lastWriteInput).toEqual({ meetingId: MEETING_1, shorter: true });
    expect(written).toEqual({
      ok: true,
      value: {
        state: 'written',
        errorCode: null,
        lines: ['• Đã chốt báo giá mới'],
        total: 1,
        dropped: 0,
      },
    });

    const cases: Array<[Error, string]> = [
      [makeDomainError('CHAT_RECAP_NOT_PUBLISHED', 422), 'chat-recap-not-published'],
      [makeDomainError('CHAT_RECAP_REDACTED', 422), 'chat-recap-redacted'],
      [makeDomainError('CHAT_RECAP_EMPTY', 422), 'chat-recap-empty'],
      [makeDomainError('CHAT_RECAP_OFF', 422), 'chat-recap-off'],
      [makeDomainError('CHAT_RECAP_BUSY', 429, 30), 'chat-recap-busy'],
      [makeDomainError('VY_NOT_ALLOWED', 403), 'vy-not-allowed'],
      [makeDomainError('AI_BUDGET_EXHAUSTED', 422), 'ai-budget'],
      [makeDomainError('AI_STOPPED', 422), 'ai-stopped'],
    ];

    for (const [err, expectedReason] of cases) {
      const failingClient = {
        meetings: {
          chatRecap: {
            write: async () => {
              throw err;
            },
          },
        },
      } as unknown as LudyClient;
      const out = await writeMeetingChatRecap(
        { client: failingClient },
        { meetingId: MEETING_1, role: 'owner', aiEnabled: true },
      );
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.reason).toBe(expectedReason);
        expect(MESSAGES.vi[safeMeetingErrorKey(out.reason)]).toBeTruthy();
        if (expectedReason === 'chat-recap-busy') {
          expect(out.retryAfterSeconds).toBe(30);
        }
      }
    }
  });

  it('sanitizes malformed chatRecap status/answer responses and maps fallback/blocked codes', () => {
    expect(buildChatRecapWriteInput({ meetingId: 'bad' })).toEqual({
      ok: false,
      reason: 'invalid-input',
    });

    const normalizedStatus = sanitizeChatRecapStatus(
      {
        meetingId: 'bad-id',
        ready: true,
        notReadyReason: null,
        lines: [],
        shortLines: [],
        total: 5000,
        available: true,
        reason: 'budget',
        estimate: { inputTokens: -5, outputTokens: 200, cost: 'not-a-number' },
      },
      MEETING_1,
    );
    expect(normalizedStatus.meetingId).toBe(MEETING_1);
    expect(normalizedStatus.ready).toBe(false);
    expect(normalizedStatus.notReadyReason).toBe('empty');
    expect(normalizedStatus.available).toBe(false);
    expect(normalizedStatus.total).toBe(1000);
    expect(normalizedStatus.estimate).toEqual({ inputTokens: 0, outputTokens: 200, cost: null });

    const normalizedAnswer = sanitizeChatRecapAnswer({
      state: 'written',
      errorCode: 'lowercase-invalid',
      lines: [],
      total: -1,
      dropped: 9999,
    });
    expect(normalizedAnswer).toEqual({
      state: 'fallback',
      errorCode: null,
      lines: [],
      total: 0,
      dropped: 1000,
    });

    expect(chatRecapBlockedReasonKey('forbidden')).toBe('meetings.detail.chatRecap.blockedForbidden');
    expect(chatRecapBlockedReasonKey('paused')).toBe('meetings.detail.chatRecap.blockedPaused');
    expect(chatRecapBlockedReasonKey('budget')).toBe('meetings.detail.chatRecap.blockedBudget');
    expect(chatRecapBlockedReasonKey('off')).toBeNull();
    expect(chatRecapBlockedReasonKey(null)).toBeNull();

    for (const code of [
      'CHAT_RECAP_UNPARSABLE',
      'CHAT_RECAP_TIMEOUT',
      'CHAT_RECAP_FAILED',
      'CHAT_RECAP_BUSY',
      'AI_BUDGET_EXHAUSTED',
      'AI_STOPPED',
      'VY_RUN_BUSY',
      'UNKNOWN_CODE',
      null,
    ]) {
      const key = chatRecapRunErrorCodeKey(code);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
  });
});

describe('Slice 3s - Query key isolation and redaction/org eviction', () => {
  it('evicts chat-recap-status per (serverUrl, orgSlug, userId, meetingId) on not-found, redaction, and org revoke', async () => {
    const qc = new QueryClient();
    const keyOrgAM1 = ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const keyOrgAM2 = ['meetings', 'chat-recap-status', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const keyOrgBM1 = ['meetings', 'chat-recap-status', SERVER, ORG_B, USER_1, MEETING_1] as const;

    qc.setQueryData(keyOrgAM1, { ready: true });
    qc.setQueryData(keyOrgAM2, { ready: true });
    qc.setQueryData(keyOrgBM1, { ready: true });

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(keyOrgAM1)).toBeUndefined();
    expect(qc.getQueryData(keyOrgAM2)).toEqual({ ready: true });
    expect(qc.getQueryData(keyOrgBM1)).toEqual({ ready: true });

    qc.setQueryData(keyOrgAM1, { ready: true });
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
      removeCachedMeetingData: true,
    });
    expect(qc.getQueryData(keyOrgAM1)).toBeUndefined();
    expect(qc.getQueryData(keyOrgAM2)).toEqual({ ready: true });
    expect(qc.getQueryData(keyOrgBM1)).toEqual({ ready: true });

    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A });
    expect(qc.getQueryData(keyOrgAM2)).toBeUndefined();
    expect(qc.getQueryData(keyOrgBM1)).toEqual({ ready: true });
  });
});

describe('Slice 3s - i18n parity, SPDX, and mobile policy guardrails', () => {
  it('keeps complete VI/EN i18n parity for meetings.detail.chatRecap.* with zero em dashes', () => {
    const keys = Object.keys(MESSAGES.vi).filter((k) =>
      k.startsWith('meetings.detail.chatRecap.'),
    ) as Array<keyof typeof MESSAGES.vi>;
    expect(keys.length).toBeGreaterThanOrEqual(40);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of keys) {
      const viVal = MESSAGES.vi[key];
      const enVal = MESSAGES.en[key];
      expect(viVal.trim().length, `vi:${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `en:${key}`).toBeGreaterThan(0);
      expect(viVal, `vi em dash:${key}`).not.toContain('—');
      expect(enVal, `en em dash:${key}`).not.toContain('—');
      expect(viVal, `vi no Hoi coworker:${key}`).not.toMatch(/\bHỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/);
      const viVars = [...viVal.matchAll(placeholderRe)].map((m) => m[0]).sort();
      const enVars = [...enVal.matchAll(placeholderRe)].map((m) => m[0]).sort();
      expect(viVars, `placeholders:${key}`).toEqual(enVars);
    }
  });

  it('keeps SPDX header, lazy status query key scoping, and no em dashes in ChatRecapModal.tsx', () => {
    const src = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/ChatRecapModal.tsx'), 'utf8');
    expect(src.split('\n')[0]).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
    expect(src).not.toContain('—');
    expect(src).toContain("['meetings', 'chat-recap-status', serverUrl, orgSlug, userId ?? '', meetingId]");
    expect(src).toContain('enabled: visible && canCallVy');
    expect(src).toContain('sharePort.shareText');
    expect(src).toContain('sharePort.copyText');
    expect(src).toContain('setWriteBlockedReason');
    expect(src).toContain('qc.removeQueries({ queryKey: statusQueryKey, exact: true })');
    expect(src).toContain("vyAnswer?.state === 'none'");
  });
});
