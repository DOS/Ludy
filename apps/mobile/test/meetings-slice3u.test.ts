// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3u (#9756, Refs #4889):
// (1) Next Follow-up Meeting Calendar Block (deterministic, explicit confirm, open-items fallback),
// (2) Meeting-Level Pre-Meeting Context Brief (numbered deterministic facts, decimal-string money,
//     1-tap copy/share omitting stale Vy recaps & zero UUIDs, lazy opt-in Vy recap skipped when AI off),
// (3) Keyword Tracker Hits (deterministic counts & tap-to-seek timestamp formatting),
// plus tenancy/revocation/redaction/series cache isolation and VI/EN i18n parity.

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  confirmNextMeeting,
  loadMeetingBriefFacts,
  loadMeetingBriefStatus,
  loadMeetingTrackerHits,
  loadNextMeetingStatus,
  writeMeetingBrief,
} from '../src/screens/meetings/actions.ts';
import {
  briefRunErrorCodeKey,
  buildMeetingBriefLines,
  buildNextMeetingConfirmPayload,
  canShowNextMeetingCard,
  canViewMeetingBrief,
  canViewMeetingTrackerHits,
  clearRevokedMeetingsQueries,
  evictNotFoundMeetingQueries,
  extractPublishedOpenAgendaItems,
  formatBriefMoneyDisplay,
  formatIsoDayForLocale,
  formatMeetingBriefPrepPlainText,
  formatNextMeetingClock,
  formatNextMeetingInviteText,
  formatNextMeetingOpenItemsFallbackText,
  formatTrackerHitTimestamp,
  groupedMoneyAmount,
  invalidateMeetingQueriesAfterRedaction,
  invalidateMeetingQueriesAfterSeriesSet,
  isMeetingBriefAnswerFresh,
  meetingBriefBlockedReason,
  meetingBriefPageFactsKey,
  parseNextMeetingClockToMinute,
  resolveNextMeetingOptions,
  safeMeetingErrorKey,
  sanitizeMeetingTrackerHits,
  shiftNextMeetingMinute,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingResults,
  type NextMeetingStatus,
  type OrgMemberSummary,
} from '../src/screens/meetings/model.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const PREV_MEETING = '00000000-0000-4000-8000-000000000203';
const RESULT_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_1 = '00000000-0000-4000-8000-000000000401';
const ITEM_2 = '00000000-0000-4000-8000-000000000402';
const EVENT_1 = '00000000-0000-4000-8000-000000000501';
const PARTY_1 = '00000000-0000-4000-8000-000000000601';
const DEAL_1 = '00000000-0000-4000-8000-000000000602';
const BILL_1 = '00000000-0000-4000-8000-000000000603';
const INV_1 = '00000000-0000-4000-8000-000000000604';
const ENV_1 = '00000000-0000-4000-8000-000000000605';
const TERM_1 = '00000000-0000-4000-8000-000000000701';
const TERM_2 = '00000000-0000-4000-8000-000000000702';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const ORG_MEMBERS: OrgMemberSummary[] = [
  { userId: USER_1, displayName: 'Minh An', email: 'an@example.com', role: 'owner' },
  { userId: USER_2, displayName: 'Thanh Bình', email: 'binh@example.org', role: 'member' },
];

function makeDomainError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    ...(retryAfterSeconds !== undefined ? { data: { retryAfterSeconds } } : {}),
  });
}

function makeResults(overrides: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    draft: null,
    published: {
      id: RESULT_1,
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt kế hoạch triển khai quý 4.',
      decisions: ['Thống nhất lịch bàn giao'],
      tainted: false,
    },
    items: [
      {
        id: ITEM_1,
        stage: 'published',
        status: 'suggested',
        title: `Gửi báo giá cuối cho khách ${PARTY_1}`,
        who: 'Minh An',
        whoUserId: USER_1,
        when: 'thứ Ba tuần sau',
        whenDate: '2026-12-22',
        transcriptSeconds: 45,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: true,
        suggestion: null,
      },
      {
        id: ITEM_2,
        stage: 'published',
        status: 'dismissed',
        title: 'Việc đã bỏ qua',
        who: '',
        whoUserId: null,
        when: '',
        whenDate: null,
        transcriptSeconds: 60,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: false,
        suggestion: null,
      },
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...overrides,
  };
}

function makeBriefFacts(overrides: Partial<MeetingBriefFacts> = {}): MeetingBriefFacts {
  return {
    previous: {
      meetingId: PREV_MEETING,
      title: `Họp tuần 49 ${PREV_MEETING}`,
      startedAt: '2026-12-10T02:00:00.000Z',
    },
    decisions: [`Chốt giá gói chuẩn — ${DEAL_1}`],
    items: [
      {
        id: ITEM_1,
        title: 'Gửi hợp đồng bản cuối',
        who: 'Minh An',
        whoUserId: USER_1,
        when: 'thứ Sáu',
        whenDate: '2026-12-18',
        taskStatus: 'in_progress',
        due: '2026-12-18T17:00:00.000Z',
        assigneeSeat: 'Kinh doanh',
        assigned: true,
      },
    ],
    customer: { partyId: PARTY_1, name: 'Công ty Minh An' },
    deals: [
      {
        id: DEAL_1,
        title: 'Gói triển khai Q4',
        stage: 'Thương thảo',
        amount: '15000000.00',
        expectedClose: '2026-12-30',
      },
    ],
    supplier: {
      partyId: PARTY_1,
      payableCount: 2,
      payableTotals: [{ currency: 'VND', amount: '4500000' }],
      omittedCurrencyCount: 1,
      oldestPayableDate: '2026-11-15',
      recentBills: [
        {
          id: BILL_1,
          number: 'HD-001',
          date: '2026-12-01',
          total: '2500000.50',
          currency: 'VND',
          paid: false,
        },
      ],
    },
    receivable: {
      partyId: PARTY_1,
      openCount: 1,
      overdueCount: 1,
      openTotals: [{ currency: 'VND', amount: '12000000' }],
      overdueTotals: [{ currency: 'VND', amount: '12000000' }],
      omittedCurrencyCount: 0,
      oldestOverdueDate: '2026-11-20',
      lastPaidDate: '2026-11-05',
      recentInvoices: [
        {
          id: INV_1,
          number: 'INV-102',
          issuedOn: '2026-11-01',
          dueOn: '2026-11-20',
          total: '12000000',
          currency: 'VND',
          status: 'overdue',
        },
      ],
    },
    sign: {
      partyId: PARTY_1,
      contracts: [
        {
          id: ENV_1,
          title: 'Hợp đồng dịch vụ 2026',
          status: 'in_progress',
          signedCount: 1,
          signerCount: 2,
          expiresAt: '2026-12-28T10:00:00.000Z',
          completedAt: null,
        },
      ],
      obligations: [
        {
          envelopeId: ENV_1,
          title: 'Nghiệm thu giai đoạn 1',
          expiryDate: '2027-06-30',
          renewalNoticeDate: '2027-05-30',
          autoRenew: true,
          contractValue: '150000000',
          currency: 'VND',
          pendingCount: 1,
          overdueCount: 0,
          pendingItems: [
            { id: 'obl-1', title: 'Bàn giao biên bản', dueDate: '2026-12-25', overdue: false },
          ],
        },
      ],
    },
    empty: false,
    ...overrides,
  };
}

describe('Slice 3u - Next-Meeting Calendar Block models, guards, and open-items fallback', () => {
  it('enforces recorder-only, non-viewer, published-minutes, and healthy-session eligibility', () => {
    const base = {
      isRecorder: true,
      role: 'member' as const,
      hasPublishedMinutes: true,
      resultsRestricted: false,
      accessRevoked: false,
    };
    expect(canShowNextMeetingCard(base)).toBe(true);
    expect(canShowNextMeetingCard({ ...base, isRecorder: false })).toBe(false);
    expect(canShowNextMeetingCard({ ...base, role: 'viewer' })).toBe(false);
    expect(canShowNextMeetingCard({ ...base, hasPublishedMinutes: false })).toBe(false);
    expect(canShowNextMeetingCard({ ...base, resultsRestricted: true })).toBe(false);
    expect(canShowNextMeetingCard({ ...base, accessRevoked: true })).toBe(false);
  });

  it('parses, formats, and shifts 5-minute aligned meeting clocks safely', () => {
    expect(formatNextMeetingClock(540)).toBe('09:00');
    expect(formatNextMeetingClock(1435)).toBe('23:55');
    expect(parseNextMeetingClockToMinute('09:00')).toBe(540);
    expect(parseNextMeetingClockToMinute('09:03')).toBe(545);
    expect(parseNextMeetingClockToMinute('23:59')).toBe(1435);
    expect(parseNextMeetingClockToMinute('24:00')).toBeNull();
    expect(parseNextMeetingClockToMinute('12:60')).toBeNull();
    expect(parseNextMeetingClockToMinute('invalid')).toBeNull();
    expect(shiftNextMeetingMinute(540, 15)).toBe(555);
    expect(shiftNextMeetingMinute(5, -15)).toBe(0);
    expect(shiftNextMeetingMinute(1430, 15)).toBe(1435);
  });

  it('prefers published action-item candidates over free-day suggestions and requires explicit confirm', () => {
    const withCandidates: NextMeetingStatus = {
      meetingId: MEETING_1,
      candidates: [{ day: '2026-12-22', itemTitle: 'Họp lại thứ Ba', added: false }],
      suggestions: [{ day: '2026-12-23', startMinute: 600, added: false }],
      startMinute: 540,
      lengthMinutes: 60,
      title: 'Họp tiếp',
      agenda: ['Chốt hợp đồng'],
    };
    const r1 = resolveNextMeetingOptions(withCandidates);
    expect(r1.suggested).toBe(false);
    expect(r1.options).toHaveLength(1);
    expect(r1.options[0]?.day).toBe('2026-12-22');

    const withSuggestions: NextMeetingStatus = { ...withCandidates, candidates: [] };
    const r2 = resolveNextMeetingOptions(withSuggestions);
    expect(r2.suggested).toBe(true);
    expect(r2.options[0]?.startMinute).toBe(600);

    // Explicit confirmed: true required + real calendar date + 5-min alignment
    expect(
      buildNextMeetingConfirmPayload({
        meetingId: MEETING_1,
        day: '2026-12-22',
        startMinute: 540,
        lengthMinutes: 60,
        confirmed: false,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildNextMeetingConfirmPayload({
        meetingId: MEETING_1,
        day: '2026-02-31',
        startMinute: 540,
        lengthMinutes: 60,
        confirmed: true,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildNextMeetingConfirmPayload({
        meetingId: MEETING_1,
        day: '2026-12-22',
        startMinute: 542,
        lengthMinutes: 60,
        confirmed: true,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });

    expect(
      buildNextMeetingConfirmPayload({
        meetingId: MEETING_1,
        day: '2026-12-22',
        startMinute: 540,
        lengthMinutes: 45,
        confirmed: true,
      }),
    ).toEqual({
      ok: true,
      payload: {
        meetingId: MEETING_1,
        day: '2026-12-22',
        startMinute: 540,
        lengthMinutes: 45,
        confirmed: true,
      },
    });
  });

  it('builds clean open-items agenda fallback and invite text with zero raw UUIDs or em dashes', () => {
    const agenda = extractPublishedOpenAgendaItems(makeResults());
    expect(agenda).toEqual(['Gửi báo giá cuối cho khách']);
    expect(UUID_RE.test(agenda.join('\n'))).toBe(false);

    const invite = formatNextMeetingInviteText({
      title: `Họp tiếp — ${MEETING_1}`,
      dayLabel: formatIsoDayForLocale('2026-12-22', 'vi'),
      minute: 540,
      agendaTitle: 'Nội dung dự kiến',
      agenda,
    });
    expect(invite).toContain('22/12/2026 09:00');
    expect(invite).toContain('- Gửi báo giá cuối cho khách');
    expect(UUID_RE.test(invite)).toBe(false);
    expect(invite).not.toContain('—');

    const fallback = formatNextMeetingOpenItemsFallbackText({
      title: `Họp tiếp ${MEETING_1}`,
      agendaTitle: 'Nội dung dự kiến',
      agenda,
    });
    expect(fallback).toContain('- Gửi báo giá cuối cho khách');
    expect(UUID_RE.test(fallback)).toBe(false);
    expect(fallback).not.toContain('—');
  });
});

describe('Slice 3u - Meeting-Level Pre-Meeting Context Brief models, money formatting & stale recap omission', () => {
  it('formats decimal money strings purely without JS float precision loss', () => {
    expect(groupedMoneyAmount('15000000.00')).toBe('15.000.000');
    expect(groupedMoneyAmount('1250.50')).toBe('1.250,50');
    expect(groupedMoneyAmount('999999999999999999.75')).toBe('999.999.999.999.999.999,75');
    expect(formatBriefMoneyDisplay('15000000.00', 'VND')).toBe('15.000.000 VND');
    expect(formatBriefMoneyDisplay('4200.25', 'USD')).toBe('4.200,25 USD');
  });

  it('builds numbered brief facts across all 9 kinds and omits stale or unkeyed Vy recaps from copy text', () => {
    expect(canViewMeetingBrief({ role: 'member', accessRevoked: false })).toBe(true);
    expect(canViewMeetingBrief({ role: 'viewer', accessRevoked: false })).toBe(false);
    expect(canViewMeetingBrief({ role: 'owner', accessRevoked: true })).toBe(false);

    const facts = makeBriefFacts();
    const lines = buildMeetingBriefLines(facts);
    expect(lines.map((l) => l.kind)).toEqual([
      'decision',
      'item',
      'deal',
      'supplier_payable',
      'supplier_bill',
      'customer_receivable',
      'customer_invoice',
      'sign_contract',
      'sign_obligation',
    ]);
    expect(lines.map((l) => l.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const pageKey = meetingBriefPageFactsKey(facts);
    expect(pageKey).toMatch(/^[0-9a-f]{16}$/);

    const freshAnswer: MeetingBriefAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Cần bám sát hóa đơn quá hạn 12.000.000 VND.', facts: [6, 7] }],
      dropped: 0,
      factsKey: pageKey,
    };
    const staleAnswer: MeetingBriefAnswer = { ...freshAnswer, factsKey: '0000000000000000' };
    const unkeyedAnswer: MeetingBriefAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Tóm tắt không khóa.', facts: [1] }],
      dropped: 0,
    };

    expect(isMeetingBriefAnswerFresh(freshAnswer, pageKey)).toBe(true);
    expect(isMeetingBriefAnswerFresh(staleAnswer, pageKey)).toBe(false);
    expect(isMeetingBriefAnswerFresh(unkeyedAnswer, pageKey)).toBe(false);

    const textFresh = formatMeetingBriefPrepPlainText(facts, {
      locale: 'vi',
      orgMembers: ORG_MEMBERS,
      vyAnswer: freshAnswer,
      meetingTitle: `Họp khách hàng ${MEETING_1}`,
    });
    expect(textFresh).toContain('Vy tóm tắt (bản nháp):');
    expect(textFresh).toContain('Cần bám sát hóa đơn quá hạn 12.000.000 VND.');
    expect(textFresh).toContain('15.000.000 VND');
    expect(textFresh).toContain('2.500.000,50 VND');
    expect(UUID_RE.test(textFresh)).toBe(false);
    expect(textFresh).not.toContain('—');

    const textStale = formatMeetingBriefPrepPlainText(facts, {
      locale: 'en',
      orgMembers: ORG_MEMBERS,
      vyAnswer: staleAnswer,
      meetingTitle: 'Customer Sync',
    });
    expect(textStale).not.toContain('Vy summary (draft):');
    expect(textStale).toContain('Prepare for the meeting: Customer Sync');
    expect(textStale).toContain('Decided at the previous meeting:');
    expect(textStale).toContain('Still open:');
    expect(textStale).toContain('Open deals (Công ty Minh An):');
    expect(textStale).toContain('Payables and recent bills (Công ty Minh An):');
    expect(textStale).toContain('Receivables and recent invoices (Công ty Minh An):');
    expect(textStale).toContain('eSign contracts and obligations (Công ty Minh An):');
    expect(UUID_RE.test(textStale)).toBe(false);
    expect(textStale).not.toContain('—');

    expect(
      meetingBriefBlockedReason({ enabled: true, reason: null, estimate: null }, false),
    ).toBe('off');
    expect(
      meetingBriefBlockedReason({ enabled: false, reason: 'budget', estimate: null }, true),
    ).toBe('budget');
    expect(
      meetingBriefBlockedReason({ enabled: true, reason: null, estimate: null }, true),
    ).toBeNull();

    for (const code of [
      'AI_BUDGET_EXHAUSTED',
      'AI_STOPPED',
      'BRIEF_TIMEOUT',
      'BRIEF_FAILED',
      'BRIEF_UNPARSABLE',
      'BRIEF_TOO_LONG',
      'BRIEF_NOTHING',
      'BRIEF_BUSY',
      'UNKNOWN',
      null,
    ]) {
      expect(MESSAGES.vi[briefRunErrorCodeKey(code)]).toBeTruthy();
      expect(MESSAGES.en[briefRunErrorCodeKey(code)]).toBeTruthy();
    }
  });
});

describe('Slice 3u - Keyword Tracker Hits formatting & all 6 RPC action wrappers', () => {
  it('formats seek timestamps safely and enforces AI-off, offline, viewer, recorder, and error guards', async () => {
    expect(canViewMeetingTrackerHits({ role: 'member', accessRevoked: false })).toBe(true);
    expect(canViewMeetingTrackerHits({ role: 'viewer', accessRevoked: false })).toBe(false);
    expect(formatTrackerHitTimestamp(0)).toBe('00:00');
    expect(formatTrackerHitTimestamp(65)).toBe('01:05');
    expect(formatTrackerHitTimestamp(3661)).toBe('1:01:01');
    expect(formatTrackerHitTimestamp(-10)).toBe('00:00');
    expect(formatTrackerHitTimestamp(Number.NaN)).toBe('00:00');

    const sanitizedHits = sanitizeMeetingTrackerHits(
      {
        meetingId: MEETING_1,
        tracked: 2,
        hits: [
          { id: TERM_1, term: 'hợp đồng', count: 3, seconds: [12.8, 95, -5], more: false },
          { id: 'bad-id', term: 'ignore', count: 1, seconds: [1], more: false },
          { id: TERM_2, term: 'giá', count: 0, seconds: [], more: false },
        ],
      },
      MEETING_1,
    );
    expect(sanitizedHits.hits).toEqual([
      { id: TERM_1, term: 'hợp đồng', count: 3, seconds: [12, 95], more: false },
    ]);

    let aiCalls = 0;
    const client = {
      meetings: {
        next: {
          status: async () => ({
            meetingId: MEETING_1,
            candidates: [],
            suggestions: [],
            startMinute: 540,
            lengthMinutes: 60,
            title: 'Họp tiếp',
            agenda: [],
          }),
          confirm: async () => ({
            eventId: EVENT_1,
            day: '2026-12-22',
            startsAt: '2026-12-22T02:00:00.000Z',
            endsAt: '2026-12-22T03:00:00.000Z',
            alreadyAdded: false,
          }),
        },
        brief: {
          facts: async () => makeBriefFacts(),
          status: async () => {
            aiCalls += 1;
            throw new Error('must not call brief.status when AI is off');
          },
          write: async () => {
            aiCalls += 1;
            throw new Error('must not call brief.write when AI is off');
          },
        },
        tracker: {
          hits: async () => ({
            meetingId: MEETING_1,
            tracked: 1,
            hits: [{ id: TERM_1, term: 'hợp đồng', count: 2, seconds: [10, 80], more: false }],
          }),
        },
      },
    } as unknown as LudyClient;

    // AI off skips brief.status & brief.write with 0 RPC calls.
    expect(
      await loadMeetingBriefStatus({ client }, { role: 'owner', aiEnabled: false }),
    ).toEqual({ ok: true, value: { enabled: false, reason: 'off', estimate: null } });
    expect(
      await writeMeetingBrief({ client }, { meetingId: MEETING_1, role: 'owner', aiEnabled: false }),
    ).toEqual({ ok: false, reason: 'brief-off' });
    expect(aiCalls).toBe(0);

    // Offline, viewer, non-recorder, and unconfirmed guards
    expect(
      await loadNextMeetingStatus(
        { client, isOffline: true },
        { meetingId: MEETING_1, role: 'owner', isRecorder: true },
      ),
    ).toEqual({ ok: false, reason: 'offline' });
    expect(
      await loadNextMeetingStatus(
        { client },
        { meetingId: MEETING_1, role: 'member', isRecorder: false },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
    expect(
      await confirmNextMeeting(
        { client },
        {
          meetingId: MEETING_1,
          day: '2026-12-22',
          startMinute: 540,
          lengthMinutes: 60,
          confirmed: false,
          role: 'owner',
          isRecorder: true,
        },
      ),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      await loadMeetingBriefFacts({ client }, { meetingId: MEETING_1, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await loadMeetingTrackerHits({ client }, { meetingId: MEETING_1, role: 'viewer' }),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Happy-path deterministic calls work with AI off
    const nextRes = await confirmNextMeeting(
      { client },
      {
        meetingId: MEETING_1,
        day: '2026-12-22',
        startMinute: 540,
        lengthMinutes: 60,
        confirmed: true,
        role: 'owner',
        isRecorder: true,
      },
    );
    expect(nextRes.ok).toBe(true);
    const briefRes = await loadMeetingBriefFacts({ client }, { meetingId: MEETING_1, role: 'member' });
    expect(briefRes.ok).toBe(true);
    const hitsRes = await loadMeetingTrackerHits({ client }, { meetingId: MEETING_1, role: 'member' });
    expect(hitsRes.ok).toBe(true);

    // Domain error mapping
    const errorCases: Array<[Error, string]> = [
      [makeDomainError('NEXT_MEETING_NO_MINUTES', 409), 'next-meeting-no-minutes'],
      [makeDomainError('NEXT_MEETING_DATE_INVALID', 422), 'next-meeting-date-invalid'],
      [makeDomainError('NEXT_MEETING_PAST', 422), 'next-meeting-past'],
      [makeDomainError('NEXT_MEETING_SLOT_BUSY', 409), 'next-meeting-slot-busy'],
      [makeDomainError('BRIEF_OFF', 422), 'brief-off'],
      [makeDomainError('BRIEF_BUSY', 429, 30), 'brief-busy'],
    ];
    for (const [err, expectedReason] of errorCases) {
      const errClient = {
        meetings: {
          next: {
            confirm: async () => {
              throw err;
            },
          },
        },
      } as unknown as LudyClient;
      const out = await confirmNextMeeting(
        { client: errClient },
        {
          meetingId: MEETING_1,
          day: '2026-12-22',
          startMinute: 540,
          lengthMinutes: 60,
          confirmed: true,
          role: 'owner',
          isRecorder: true,
        },
      );
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.reason).toBe(expectedReason);
        expect(MESSAGES.vi[safeMeetingErrorKey(out.reason)]).toBeTruthy();
        expect(MESSAGES.en[safeMeetingErrorKey(out.reason)]).toBeTruthy();
        if (expectedReason === 'brief-busy') {
          expect(out.retryAfterSeconds).toBe(30);
        }
      }
    }
  });
});

describe('Slice 3u - Tenant cache isolation, eviction, redaction, series invalidation & i18n parity', () => {
  it('isolates Slice 3u React Query keys by (serverUrl, orgSlug, userId, meetingId) across evictions', async () => {
    const qc = new QueryClient();
    const kNextM1 = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kBriefFactsM1 = ['meetings', 'brief-facts', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kBriefStatusM1 = ['meetings', 'brief-status', SERVER, ORG_A, USER_1, MEETING_1] as const;
    const kTrackerM1 = ['meetings', 'tracker-hits', SERVER, ORG_A, USER_1, MEETING_1] as const;

    const kNextM2 = ['meetings', 'next-status', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kBriefFactsM2 = ['meetings', 'brief-facts', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kTrackerM2 = ['meetings', 'tracker-hits', SERVER, ORG_A, USER_1, MEETING_2] as const;
    const kTrackerOrgB = ['meetings', 'tracker-hits', SERVER, ORG_B, USER_1, MEETING_1] as const;
    const kBriefFactsOrgB = ['meetings', 'brief-facts', SERVER, ORG_B, USER_1, MEETING_1] as const;

    for (const k of [
      kNextM1,
      kBriefFactsM1,
      kBriefStatusM1,
      kTrackerM1,
      kNextM2,
      kBriefFactsM2,
      kTrackerM2,
      kTrackerOrgB,
      kBriefFactsOrgB,
    ]) {
      qc.setQueryData(k, { seeded: k.join(':') });
    }

    // Not-found eviction clears MEETING_1 keys + ORG_A brief-facts (since M2 may reference M1 as previous),
    // while preserving M2's next-status/tracker-hits and ALL ORG_B keys.
    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(kNextM1)).toBeUndefined();
    expect(qc.getQueryData(kBriefFactsM1)).toBeUndefined();
    expect(qc.getQueryData(kBriefStatusM1)).toBeUndefined();
    expect(qc.getQueryData(kTrackerM1)).toBeUndefined();
    expect(qc.getQueryData(kBriefFactsM2)).toBeUndefined();
    expect(qc.getQueryData(kNextM2)).toBeDefined();
    expect(qc.getQueryData(kTrackerM2)).toBeDefined();
    expect(qc.getQueryData(kTrackerOrgB)).toBeDefined();
    expect(qc.getQueryData(kBriefFactsOrgB)).toBeDefined();

    // Redaction removes MEETING_1's Slice 3u caches without touching ORG_B.
    qc.setQueryData(kNextM1, { seeded: 'next' });
    qc.setQueryData(kBriefFactsM1, { seeded: 'brief' });
    qc.setQueryData(kBriefStatusM1, { seeded: 'brief-status' });
    qc.setQueryData(kTrackerM1, { seeded: 'tracker' });
    await invalidateMeetingQueriesAfterRedaction(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryData(kNextM1)).toBeUndefined();
    expect(qc.getQueryData(kBriefFactsM1)).toBeUndefined();
    expect(qc.getQueryData(kBriefStatusM1)).toBeUndefined();
    expect(qc.getQueryData(kTrackerM1)).toBeUndefined();
    expect(qc.getQueryData(kTrackerOrgB)).toBeDefined();

    // Series update invalidates brief-facts in ORG_A only.
    qc.setQueryData(kBriefFactsM1, { seeded: 'brief' });
    await invalidateMeetingQueriesAfterSeriesSet(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      userId: USER_1,
      meetingId: MEETING_1,
    });
    expect(qc.getQueryState(kBriefFactsM1)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(kBriefFactsOrgB)?.isInvalidated).toBe(false);

    // Scope revocation clears ORG_A without touching ORG_B.
    clearRevokedMeetingsQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A });
    expect(qc.getQueryData(kNextM2)).toBeUndefined();
    expect(qc.getQueryData(kTrackerM2)).toBeUndefined();
    expect(qc.getQueryData(kTrackerOrgB)).toBeDefined();
    expect(qc.getQueryData(kBriefFactsOrgB)).toBeDefined();
  });

  it('enforces SPDX, zero kernel-contract imports, lazy guards, refetchOnWindowFocus: false, and VI/EN i18n parity', () => {
    const nextSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/NextMeetingCard.tsx'), 'utf8');
    const briefSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/meetings/MeetingBriefCard.tsx'), 'utf8');
    const trackerSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingTrackerHitsCard.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    for (const src of [nextSrc, briefSrc, trackerSrc]) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).toContain('refetchOnWindowFocus: false');
      expect(src).not.toContain('@ludy/kernel-contract');
      expect(src).not.toContain('—');
    }
    expect(nextSrc).toContain('session.subscribe');
    expect(briefSrc).toContain('session.subscribe');
    expect(briefSrc).toContain('enabled: canQueryBriefStatus');
    expect(detailSrc).toContain('<NextMeetingCard');
    expect(detailSrc).toContain('<MeetingBriefCard');
    expect(detailSrc).toContain('<MeetingTrackerHitsCard');

    const keys = Object.keys(MESSAGES.vi).filter(
      (key) =>
        key.startsWith('meetings.detail.next.') ||
        key.startsWith('meetings.detail.brief.') ||
        key.startsWith('meetings.detail.trackers.'),
    );
    expect(keys.length).toBeGreaterThan(100);

    const placeholdersOf = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of keys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toContain('—');
      expect(enVal).not.toContain('—');
      expect(viVal).not.toMatch(/Hỏi (?:Ly|Uy|Dy|My|Ty|Vy)\b/i);
      expect(placeholdersOf(viVal)).toEqual(placeholdersOf(enVal));
    }
  });
});
