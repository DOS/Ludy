// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Meetings offline-first smart filter chips, Vietnam-timezone grouping rows,
// Hermes-safe Vietnamese diacritic folding, plain-ASCII payment promise detection, and ADR-0047
// draft-excluded offline knowledge search (#12576).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CachedMeetingsSnapshot } from '../src/screens/meetings/cache.ts';
import {
  buildMobileMeetingListRows,
  buildOnlineMobileKnowledgeHits,
  cleanMobileKnowledgeQuery,
  computeMobileSmartChipCounts,
  detectMobilePaymentPromise,
  filterMeetingsByMobileSmartChip,
  filterMobileKnowledgeHits,
  foldVietnameseForSearch,
  getMobileHubSmartViewsCopy,
  mergeMobileKnowledgeHits,
  MOBILE_MEETING_GROUP_MODES,
  MOBILE_MEETING_SMART_CHIPS,
  searchOfflineMeetingKnowledge,
  summarizeMobileKnowledgeHits,
} from '../src/screens/meetings/hub-smart-views-model.ts';
import type {
  DecisionRegisterRow,
  MeetingActionItem,
  MeetingDetail,
  MeetingListItem,
  MeetingResults,
  MeetingSearchHit,
  OpenActionItemRow,
} from '../src/screens/meetings/model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const SERVER_A = 'https://a.example.test';
const ORG_A = 'org-alpha';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const MEETING_1 = '33333333-3333-4333-8333-333333333333';
const MEETING_2 = '44444444-4444-4444-8444-444444444444';
const MEETING_3 = '55555555-5555-4555-8555-555555555555';
const MEETING_4 = '66666666-6666-4666-8666-666666666666';
const MEETING_5 = '77777777-7777-4777-8777-777777777777';
const ACTION_1 = '88888888-8888-4888-8888-888888888881';
const ACTION_2 = '88888888-8888-4888-8888-888888888882';
const ACTION_3 = '88888888-8888-4888-8888-888888888883';
const ACTION_4 = '88888888-8888-4888-8888-888888888884';
const SEGMENT_1 = '99999999-9999-4999-8999-999999999991';
const PARTY_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const DEAL_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROJECT_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

function makeMeeting(overrides: Partial<MeetingListItem> & { id: string; title: string }): MeetingListItem {
  return {
    language: 'vi',
    visibility: 'attendees',
    status: 'completed',
    recorderUserId: USER_1,
    startedAt: '2026-12-24T02:00:00.000Z', // 2026-12-24 09:00 UTC+7
    endedAt: '2026-12-24T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: 'Phòng họp A',
    audioRetentionDate: '2026-12-31',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: null,
    readersCount: 2,
    createdAt: '2026-12-24T01:55:00.000Z',
    updatedAt: '2026-12-24T02:35:00.000Z',
    labels: [],
    ...overrides,
  };
}

function makeDetail(item: MeetingListItem, isRecorder = false): MeetingDetail {
  return {
    ...item,
    consentMethod: 'told_at_start',
    consentConfirmedBy: USER_1,
    consentConfirmedAt: item.createdAt,
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [USER_1, USER_2],
    videoRetentionDate: null,
    isRecorder,
    minutesTemplate: null,
  };
}

function makeActionItem(overrides: Partial<MeetingActionItem> & { id: string; title: string }): MeetingActionItem {
  return {
    stage: 'published',
    status: 'suggested',
    who: 'Minh',
    whoUserId: USER_1,
    when: '28/12',
    whenDate: '2026-12-28',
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

describe('Mobile Meetings Hub Smart Views Hermes static guard (#12576)', () => {
  const targets = [
    'src/screens/meetings/hub-smart-views-model.ts',
    'src/screens/meetings/QuickKnowledgeSearchModal.tsx',
    'src/screens/meetings/MeetingsListScreen.tsx',
  ] as const;

  const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;

  it('carries SPDX header, zero Hermes-unsafe regex tokens, zero em dashes, and zero contract runtime imports', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of targets) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(src.split('\n')[0], `${relPath} SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenTokens) {
        expect(src, `${relPath} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${relPath} must not import kernel-contract`).not.toContain(forbiddenContract);
      expect(src, `${relPath} must not add coworker chat trigger`).not.toMatch(
        /Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/,
      );
    }
  });
});

describe('Smart filter chips and single-pass O(N) live counts (#12576)', () => {
  // Reference clock: 2026-12-24T10:00:00.000Z => 2026-12-24 17:00 UTC+7
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z');

  const sampleList: MeetingListItem[] = [
    makeMeeting({
      id: MEETING_1,
      title: 'Họp báo giá khách hàng Alpha',
      startedAt: '2026-12-23T18:00:00.000Z', // 2026-12-24 01:00 UTC+7 (today in VN)
      openActionCount: 2,
      links: [{ kind: 'party', id: PARTY_1, name: 'Công ty Alpha' }],
      hasAudio: true,
      hasVideo: false,
      status: 'completed',
    }),
    makeMeeting({
      id: MEETING_2,
      title: 'Chốt hợp đồng Deal Q4',
      startedAt: '2026-12-17T17:00:00.000Z', // 2026-12-18 00:00 UTC+7 (exact start of 7-day window)
      openActionCount: 0,
      links: [
        { kind: 'deal', id: DEAL_1, name: 'Deal Q4' },
        { kind: 'project', id: PROJECT_1, name: 'Dự án Triển khai' },
      ],
      hasAudio: false,
      hasVideo: true,
      status: 'processing',
    }),
    makeMeeting({
      id: MEETING_3,
      title: 'Họp nội bộ chưa gắn hồ sơ',
      startedAt: '2026-12-17T16:59:59.000Z', // 2026-12-17 23:59:59 UTC+7 (8 days ago -> outside 7d)
      openActionCount: 1,
      links: [],
      hasAudio: false,
      hasVideo: false,
      status: 'error',
    }),
    makeMeeting({
      id: MEETING_4,
      title: 'Họp tháng trước',
      startedAt: null,
      createdAt: '2026-11-15T03:00:00.000Z',
      hasAudio: true,
      hasVideo: false,
      status: 'completed',
    }),
    makeMeeting({
      id: MEETING_5,
      title: 'Họp dự kiến ngày mai',
      startedAt: '2026-12-25T03:00:00.000Z', // future day -> excluded from last 7 days
      hasAudio: false,
      hasVideo: false,
      status: 'completed',
      links: [{ kind: 'project', id: PROJECT_1, name: 'Dự án Triển khai' }],
    }),
  ];

  it('computes all 8 smart chip counts accurately in one pass', () => {
    expect(MOBILE_MEETING_SMART_CHIPS).toEqual([
      'all',
      'needs_action',
      'customer_deal',
      'project',
      'unlinked',
      'has_media',
      'processing_error',
      'this_week',
    ]);

    const counts = computeMobileSmartChipCounts(sampleList, nowMs);
    expect(counts).toEqual({
      all: 5,
      needs_action: 2, // MEETING_1, MEETING_3
      customer_deal: 2, // MEETING_1 (party), MEETING_2 (deal)
      project: 2, // MEETING_2, MEETING_5
      unlinked: 2, // MEETING_3 ([]), MEETING_4 (undefined)
      has_media: 3, // MEETING_1 (audio), MEETING_2 (video), MEETING_4 (audio)
      processing_error: 2, // MEETING_2 (processing), MEETING_3 (error)
      this_week: 2, // MEETING_1 (today VN), MEETING_2 (exact 7d boundary VN)
    });
  });

  it('filters every chip preserving order and matches computeMobileSmartChipCounts', () => {
    const counts = computeMobileSmartChipCounts(sampleList, nowMs);
    for (const chip of MOBILE_MEETING_SMART_CHIPS) {
      const filtered = filterMeetingsByMobileSmartChip(sampleList, chip, nowMs);
      expect(filtered.length, `chip ${chip}`).toBe(counts[chip]);
    }
    expect(filterMeetingsByMobileSmartChip(sampleList, 'needs_action', nowMs).map((m) => m.id)).toEqual([
      MEETING_1,
      MEETING_3,
    ]);
    expect(filterMeetingsByMobileSmartChip(sampleList, 'this_week', nowMs).map((m) => m.id)).toEqual([
      MEETING_1,
      MEETING_2,
    ]);
    expect(filterMeetingsByMobileSmartChip(sampleList, 'unlinked', nowMs).map((m) => m.id)).toEqual([
      MEETING_3,
      MEETING_4,
    ]);
  });
});

describe('FlatList grouping rows (none | date_bucket | link_status) (#12576)', () => {
  const nowMs = Date.parse('2026-12-24T10:00:00.000Z'); // 2026-12-24 17:00 UTC+7
  const items: MeetingListItem[] = [
    makeMeeting({
      id: MEETING_1,
      title: 'Họp hôm nay',
      startedAt: '2026-12-23T18:30:00.000Z', // 2026-12-24 01:30 UTC+7 -> today
      links: [{ kind: 'party', id: PARTY_1, name: 'Khách A' }],
    }),
    makeMeeting({
      id: MEETING_2,
      title: 'Họp 3 ngày trước',
      startedAt: '2026-12-21T02:00:00.000Z', // 2026-12-21 -> last_7_days
      links: [],
    }),
    makeMeeting({
      id: MEETING_3,
      title: 'Họp đầu tháng',
      startedAt: '2026-12-05T02:00:00.000Z', // 2026-12-05 -> this_month
      links: [{ kind: 'project', id: PROJECT_1, name: 'Dự án B' }],
    }),
    makeMeeting({
      id: MEETING_4,
      title: 'Họp tháng trước',
      startedAt: '2026-11-28T02:00:00.000Z', // 2026-11-28 -> earlier
    }),
  ];

  it('produces flat meeting rows with item ids when groupBy is none', () => {
    expect(MOBILE_MEETING_GROUP_MODES).toEqual(['none', 'date_bucket', 'link_status']);
    const rows = buildMobileMeetingListRows(items, 'none', 'vi', nowMs);
    expect(rows.every((r) => r.kind === 'meeting')).toBe(true);
    expect(rows.map((r) => r.id)).toEqual([MEETING_1, MEETING_2, MEETING_3, MEETING_4]);
  });

  it('groups by Vietnam date_bucket and omits empty buckets', () => {
    const rows = buildMobileMeetingListRows(items, 'date_bucket', 'vi', nowMs);
    expect(rows.map((r) => (r.kind === 'header' ? `${r.key}:${r.title}:${r.count}` : r.id))).toEqual([
      'header:today:Hôm nay:1',
      MEETING_1,
      'header:last_7_days:7 ngày qua:1',
      MEETING_2,
      'header:this_month:Tháng này:1',
      MEETING_3,
      'header:earlier:Trước đó:1',
      MEETING_4,
    ]);

    const onlyToday = buildMobileMeetingListRows([items[0]!], 'date_bucket', 'en', nowMs);
    expect(onlyToday.map((r) => r.key)).toEqual(['header:today', `meeting:${MEETING_1}`]);
  });

  it('groups by link_status cleanly', () => {
    const rows = buildMobileMeetingListRows(items, 'link_status', 'vi', nowMs);
    expect(rows.map((r) => (r.kind === 'header' ? `${r.key}:${r.count}` : r.id))).toEqual([
      'header:linked:2',
      MEETING_1,
      MEETING_3,
      'header:unlinked:2',
      MEETING_2,
      MEETING_4,
    ]);
  });
});

describe('Hermes-safe Vietnamese folding and Payment Promise detection (#12576)', () => {
  it('folds NFC/NFD Vietnamese diacritics, đ/Đ, and invisible/control chars cleanly', () => {
    expect(foldVietnameseForSearch('Đặt cọc thanh toán quý 4'.normalize('NFD'))).toBe(
      'dat coc thanh toan quy 4',
    );
    expect(foldVietnameseForSearch('ĐỐI SOÁT CÔNG NỢ\u200b\u202e')).toBe('doi soat cong no');
    expect(cleanMobileKnowledgeQuery('  \u202eChuyển\tkhoản\n  ')).toBe('Chuyển khoản');
  });

  it('detects Vietnamese and English payment promises with valid numeric dates and rejects invalid/negated lines', () => {
    expect(detectMobilePaymentPromise('Khách hàng hẹn thanh toán vào ngày 28/12')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['28/12'],
    });
    expect(detectMobilePaymentPromise('Bên mua sẽ CK đợt 1 trước 05-01-2027')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['05/01/2027'],
    });
    expect(detectMobilePaymentPromise('Đặt cọc 30% theo hợp đồng', '15/01')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['15/01'],
    });
    expect(detectMobilePaymentPromise('Invoice settlement', undefined, '2026-12-30')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['30/12/2026'],
    });
    // ISO dates with day <= 12 must NOT double-match their MM-DD tail as a swapped DD/MM date
    expect(detectMobilePaymentPromise('Invoice settlement', undefined, '2026-01-05')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['05/01/2026'],
    });
    expect(detectMobilePaymentPromise('Wire deposit due 12/02/27')).toEqual({
      isPaymentPromise: true,
      promiseDates: ['12/02/2027'],
    });

    // Rejects missing date, invalid calendar date, and explicit negations
    expect(detectMobilePaymentPromise('Thảo luận quy trình thanh toán chung')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Hẹn thanh toán ngày 31/02/2026')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Không thanh toán ngày 28/12 do hủy đơn')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Không thể thanh toán 28/12')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Hủy hóa đơn ngày 28/12')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Cancel invoice 28/12')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
    expect(detectMobilePaymentPromise('Cancel payment on 28/12')).toEqual({
      isPaymentPromise: false,
      promiseDates: [],
    });
  });
});

describe('Offline instant search (ADR-0047 draft/taint & tenant fencing) and online merge (#12576)', () => {
  const m1 = makeMeeting({
    id: MEETING_1,
    title: 'Họp triển khai khách hàng Alpha',
    links: [{ kind: 'party', id: PARTY_1, name: 'Công ty Alpha' }],
  });
  const m2 = makeMeeting({
    id: MEETING_2,
    title: 'Họp công nợ tháng 12',
  });

  const results1: MeetingResults = {
    meetingId: MEETING_1,
    isRecorder: false,
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      feature: 'manual',
      stage: 'draft',
      summary: 'Bản nháp bí mật: chiết khấu nội bộ 40% chưa công bố',
      decisions: ['Quyết định nháp bí mật chiết khấu 40%'],
      tainted: false,
    },
    published: {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      feature: 'manual',
      stage: 'published',
      summary: 'Thống nhất lịch bàn giao và đặt cọc ngày 29/12.',
      decisions: ['Khách hàng chuyển khoản đặt cọc 30% trước 29/12'],
      tainted: false,
    },
    items: [
      makeActionItem({
        id: ACTION_1,
        title: 'Gửi hóa đơn thanh toán đợt 1',
        when: '29/12',
        whenDate: '2026-12-29',
        stage: 'published',
        tainted: false,
      }),
      makeActionItem({
        id: ACTION_2,
        title: 'Việc nháp bí mật chiết khấu 40%',
        stage: 'draft',
        tainted: false,
      }),
      makeActionItem({
        id: ACTION_3,
        title: 'Việc bị gắn cờ tainted thanh toán 29/12',
        stage: 'published',
        tainted: true,
      }),
      makeActionItem({
        id: ACTION_4,
        title: 'Việc đã bỏ qua thanh toán 29/12',
        stage: 'published',
        status: 'dismissed',
        tainted: false,
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };

  const snapshot: CachedMeetingsSnapshot = {
    v: 1,
    serverUrl: SERVER_A,
    orgSlug: ORG_A,
    userId: USER_1,
    savedAt: Date.now(),
    meetings: [m1, m2],
    details: {
      [MEETING_1]: {
        meetingId: MEETING_1,
        cachedAt: Date.now(),
        meeting: makeDetail(m1, false),
        results: results1,
      },
    },
  };

  it('finds published summary, published decisions, and published untainted actions offline with diacritic folding', () => {
    const hits = searchOfflineMeetingKnowledge({
      query: 'dat coc',
      meetings: [m1, m2],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });

    expect(hits.map((h) => h.key)).toContain(`decision:${MEETING_1}:1`);
    expect(hits.map((h) => h.key)).toContain(`meeting:${MEETING_1}`);
    const decisionHit = hits.find((h) => h.key === `decision:${MEETING_1}:1`);
    expect(decisionHit?.isPaymentPromise).toBe(true);
    expect(decisionHit?.promiseDates).toEqual(['29/12']);

    const actionHits = searchOfflineMeetingKnowledge({
      query: 'hoa don',
      meetings: [m1, m2],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });
    expect(actionHits.map((h) => h.key)).toEqual([`action:${ACTION_1}`]);
    expect(actionHits[0]?.isPaymentPromise).toBe(true);
  });

  it('strictly excludes unpublished drafts, tainted items, dismissed items, and cross-tenant snapshots (ADR-0047)', () => {
    const draftHits = searchOfflineMeetingKnowledge({
      query: 'chiet khau 40%',
      meetings: [m1, m2],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });
    expect(draftHits).toEqual([]);

    const taintedAndDismissedHits = searchOfflineMeetingKnowledge({
      query: 'thanh toan',
      meetings: [m1, m2],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });
    expect(taintedAndDismissedHits.map((h) => h.key)).toEqual([`action:${ACTION_1}`]);

    // Cross-tenant or blank-scope snapshot mismatch must never expose cached details
    const wrongTenantHits = searchOfflineMeetingKnowledge({
      query: 'dat coc',
      meetings: [],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: 'org-beta', userId: USER_1 },
      locale: 'vi',
    });
    expect(wrongTenantHits).toEqual([]);

    const blankUserHits = searchOfflineMeetingKnowledge({
      query: 'dat coc',
      meetings: [],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: '   ' },
      locale: 'vi',
    });
    expect(blankUserHits).toEqual([]);
  });

  it('merges online hits over offline duplicates, filters by all 6 pills, and summarizes counts', () => {
    const offline = searchOfflineMeetingKnowledge({
      query: 'thanh toan',
      meetings: [m1, m2],
      cachedSnapshot: snapshot,
      expectedScope: { serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_1 },
      locale: 'vi',
    });

    const onlineDecisions: DecisionRegisterRow[] = [
      {
        meetingId: MEETING_2,
        meetingTitle: 'Họp công nợ tháng 12',
        heldAt: '2026-12-23T09:00:00Z',
        heldOn: '2026-12-23',
        seriesId: null,
        position: 1,
        text: 'Thanh toán toàn bộ công nợ trước 30/12',
      },
    ];
    const onlineActions: OpenActionItemRow[] = [
      {
        id: ACTION_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp triển khai khách hàng Alpha',
        heldAt: '2026-12-24T02:00:00.000Z',
        title: 'Gửi hóa đơn thanh toán đợt 1',
        who: 'Minh',
        whoUserId: USER_1,
        assigneeSeat: 'Kế toán',
        when: '29/12',
        whenDate: '2026-12-29',
        overdue: true,
        assigned: false,
        taskStatus: null,
        flags: [],
        clean: true,
        links: [],
        isRecorder: true,
      },
    ];
    const onlineQuotes: MeetingSearchHit[] = [
      {
        meetingId: MEETING_2,
        meetingTitle: 'Họp công nợ tháng 12',
        heldAt: '2026-12-23T09:00:00Z',
        segmentId: SEGMENT_1,
        startSeconds: 120,
        speakerLabel: 'Lan',
        text: 'Bên mình sẽ chuyển khoản thanh toán ngày 30/12 nhé.',
        stage: 'published',
      },
    ];

    const online = buildOnlineMobileKnowledgeHits(
      { decisions: onlineDecisions, actions: onlineActions, quotes: onlineQuotes },
      'thanh toan',
      'vi',
    );
    const merged = mergeMobileKnowledgeHits(offline, online);

    // ACTION_1 deduplicated and upgraded to online (with overdue: true)
    const actionHit = merged.find((h) => h.key === `action:${ACTION_1}`);
    expect(actionHit?.origin).toBe('online');
    expect(actionHit?.overdue).toBe(true);

    const counts = summarizeMobileKnowledgeHits(merged);
    expect(counts).toEqual({
      all: 3,
      decision: 1,
      action: 1,
      payment_promise: 3,
      quote: 1,
      meeting: 0,
      meetingCount: 2,
    });

    expect(filterMobileKnowledgeHits(merged, 'payment_promise')).toHaveLength(3);
    expect(filterMobileKnowledgeHits(merged, 'quote')[0]?.segmentId).toBe(SEGMENT_1);
    expect(filterMobileKnowledgeHits(merged, 'decision')).toHaveLength(1);
    expect(filterMobileKnowledgeHits(merged, 'meeting')).toHaveLength(0);

    // Localization sanity check
    expect(getMobileHubSmartViewsCopy('vi').chips.needs_action).toBe('Có việc cần làm');
    expect(getMobileHubSmartViewsCopy('en').chips.needs_action).toBe('Open actions');
  });
});
