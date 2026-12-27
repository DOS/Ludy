// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Smart Pre-Meeting Prep & 1-click Carryover Agenda pure helpers (Initiative 4J-1, #12886):
// cross-source merging & deduplication, Vietnam-timezone overdue classification, commercial/operational
// risk signals (decimal money only), Markdown formatting, code-point-safe idempotent notes append,
// and org/user/agenda-scoped sessionStorage handoff with 15-min TTL.
import { describe, expect, it } from 'vitest';
import {
  NOTES_BODY_MAX,
  type AgendaPrepItem,
  type BriefFacts,
  type MeetingContextHistory,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import {
  CARRYOVER_HANDOFF_PREFIX,
  CARRYOVER_HANDOFF_TTL_MS,
  allCarryoverItems,
  appendCarryoverBlockToNotes,
  buildCarryoverHandoffKey,
  buildCarryoverPrepModel,
  clearAllPendingCarryoverAgendas,
  clearPendingCarryoverAgenda,
  formatCarryoverAgendaMarkdown,
  formatCarryoverDay,
  getCarryoverPrepCopy,
  readPendingCarryoverAgenda,
  resolveCarryoverPrepLocale,
  resolveCarryoverTodayDay,
  savePendingCarryoverAgenda,
  type CarryoverStorageLike,
} from '../src/lib/meeting-carryover-prep.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_MINH = '33333333-3333-4333-8333-333333333333';
const MEETING_PREV = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a01';
const MEETING_CTX_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a02';
const MEETING_CTX_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a03';
const PARTY_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a10';
const PROJECT_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11';
const AGENDA_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a20';
const ENV_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a30';

// 2026-12-20T09:00:00+07:00 => Vietnam day 2026-12-20
const NOW_VN_DEC_20 = Date.parse('2026-12-20T02:00:00.000Z');
// 2026-12-20T18:30:00Z => Vietnam day 2026-12-21T01:30:00+07:00
const NOW_UTC_LATE_VN_DEC_21 = Date.parse('2026-12-20T18:30:00.000Z');

const MEMBERS = [
  { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
  { userId: USER_MINH, displayName: null, email: 'minh@example.com' },
] as const;

function makeSeriesItem(over: Partial<SeriesOpenItem> = {}): SeriesOpenItem {
  return {
    id: 'item-1',
    title: 'Gửi báo giá cập nhật',
    who: 'Lan',
    whoUserId: USER_LAN,
    assigneeSeat: null,
    when: 'thứ sáu',
    whenDate: '2026-12-18',
    assigned: true,
    taskStatus: 'in_progress',
    due: '2026-12-18T10:00:00+07:00',
    ...over,
  };
}

function makeBrief(over: Partial<BriefFacts> = {}): BriefFacts {
  return {
    empty: false,
    previous: {
      meetingId: MEETING_PREV,
      title: 'Họp giao ban tuần 50',
      startedAt: '2026-12-14T02:00:00.000Z',
    },
    decisions: ['Chốt giá gói triển khai 45 triệu'],
    items: [makeSeriesItem()],
    customer: { partyId: PARTY_ID, name: 'Công ty An Khang' },
    deals: [],
    supplier: null,
    receivable: null,
    sign: null,
    ...over,
  };
}

function makeContextHistory(over: Partial<MeetingContextHistory> = {}): MeetingContextHistory {
  return {
    meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99',
    scopes: [{ kind: 'project', targetId: PROJECT_ID, label: 'Triển khai ERP' }],
    meetings: [
      {
        meetingId: MEETING_CTX_1,
        title: 'Khảo sát kỹ thuật ERP',
        startedAt: '2026-12-16T03:00:00.000Z',
        matchedScopes: [{ kind: 'project', targetId: PROJECT_ID, label: 'Triển khai ERP' }],
        decisions: ['Dùng API kế toán v2'],
        openItems: [
          makeSeriesItem({
            id: 'ctx-1',
            title: 'Chốt danh sách tài khoản test',
            who: 'Minh',
            whoUserId: USER_MINH,
            due: '2026-12-22T10:00:00+07:00',
            whenDate: '2026-12-22',
          }),
        ],
      },
    ],
    hasMore: false,
    totalDecisions: 1,
    totalOpenItems: 1,
    ...over,
  };
}

function makeAgendaPrep(over: Partial<AgendaPrepItem> = {}): AgendaPrepItem {
  return {
    agendaId: AGENDA_ID,
    previousMeetingId: MEETING_PREV,
    previousMeetingTitle: 'Họp giao ban tuần 50',
    previousMeetingDate: '2026-12-14T02:00:00.000Z',
    decisions: ['Giữ lịch chốt đơn thứ năm'],
    openActions: [{ title: 'Kiểm tra kho hàng cuối tháng', dueDate: '2026-12-25' }],
    ...over,
  };
}

function createMemoryStorage(options: { throwOnGet?: boolean; throwOnSet?: boolean } = {}): {
  storage: CarryoverStorageLike;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const storage: CarryoverStorageLike = {
    getItem: (key) => {
      if (options.throwOnGet) throw new Error('storage read blocked');
      return map.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (options.throwOnSet) throw new Error('quota exceeded');
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
  return { storage, map };
}

describe('buildCarryoverPrepModel (#12886)', () => {
  it('returns an empty model when all inputs are absent or empty', () => {
    const model = buildCarryoverPrepModel({ nowMs: NOW_VN_DEC_20 });
    expect(model.isEmpty).toBe(true);
    expect(model.totalCount).toBe(0);
    expect(model.defaultSelectedIds).toEqual([]);
    expect(allCarryoverItems(model)).toEqual([]);
  });

  it('merges brief, contextHistory, and agendaPrep: deduplicates by ID for keyed items (keeping distinct IDs with same title), deduplicates ID-less agendaPrep by exact tone-preserving title, and skips taskHidden items', () => {
    const brief = makeBrief({
      items: [
        makeSeriesItem({
          id: 'item-1',
          title: 'Gửi báo giá cập nhật',
          due: '2026-12-18T10:00:00+07:00',
        }),
        makeSeriesItem({
          id: 'hidden-1',
          title: 'Việc bí mật không được đọc',
          taskHidden: true,
        }),
      ],
    });
    const contextHistory = makeContextHistory({
      meetings: [
        {
          meetingId: MEETING_CTX_1,
          title: 'Họp khách hàng An Khang',
          startedAt: '2026-12-17T03:00:00.000Z',
          matchedScopes: [{ kind: 'party', targetId: PARTY_ID, label: 'An Khang' }],
          decisions: ['Chốt giá gói triển khai 45 triệu', 'Tách làm 2 đợt thanh toán'],
          openItems: [
            // Duplicate by ID -> dropped
            makeSeriesItem({ id: 'item-1', title: 'Tên khác nhưng trùng ID' }),
            // Distinct ID sharing the same title (e.g. another assignee's task) -> MUST be kept
            makeSeriesItem({
              id: 'ctx-same-title-distinct-id',
              title: 'Gửi báo giá cập nhật',
              whoUserId: USER_MINH,
              who: 'Minh',
              due: '2026-12-23T09:00:00+07:00',
              whenDate: '2026-12-23',
              assigned: true,
            }),
            // Distinct open item due soon (in 2 days)
            makeSeriesItem({
              id: 'ctx-open-1',
              title: 'Chốt danh sách tài khoản test',
              whoUserId: USER_MINH,
              who: 'Minh',
              due: '2026-12-22T09:00:00+07:00',
              whenDate: '2026-12-22',
              assigned: true,
            }),
            // Distinct unassigned item
            makeSeriesItem({
              id: 'ctx-unassigned',
              title: 'Rà soát điều khoản bảo trì',
              who: '',
              whoUserId: null,
              due: null,
              whenDate: null,
              assigned: false,
            }),
          ],
        },
      ],
    });
    const agendaPrep = makeAgendaPrep({
      openActions: [
        // Exact match (ID-less) with brief item -> deduplicated
        { title: 'Gửi báo giá cập nhật', dueDate: '2026-12-18' },
        // Distinct Vietnamese tone marks (ID-less) -> MUST NOT falsely collide
        { title: 'Gui bao gia cap nhat', dueDate: '2026-12-27' },
        { title: 'Kiểm tra kho hàng cuối tháng', dueDate: '2026-12-28' },
      ],
    });

    const model = buildCarryoverPrepModel({
      brief,
      contextHistory,
      agendaPrep,
      nowMs: NOW_VN_DEC_20,
      members: MEMBERS,
      locale: 'vi',
    });

    expect(model.isEmpty).toBe(false);
    expect(model.overdueActions).toHaveLength(1);
    expect(model.overdueActions[0]).toMatchObject({
      id: 'act:item-1',
      title: 'Gửi báo giá cập nhật',
      owner: 'Chị Lan',
      daysOverdue: 2,
      sourceKind: 'series',
    });

    // openActions sorted: dueSoon first (Dec 22 then Dec 23), then unassigned, then later dueDates
    expect(model.openActions.map((a) => a.title)).toEqual([
      'Chốt danh sách tài khoản test',
      'Gửi báo giá cập nhật',
      'Rà soát điều khoản bảo trì',
      'Gui bao gia cap nhat',
      'Kiểm tra kho hàng cuối tháng',
    ]);
    expect(model.openActions[0]).toMatchObject({ dueSoon: true, owner: 'minh@example.com', sourceKind: 'party' });
    expect(model.openActions[1]).toMatchObject({ id: 'act:ctx-same-title-distinct-id', dueSoon: true });
    expect(model.openActions[2]).toMatchObject({ unassigned: true, dueSoon: false });

    // Decisions deduplicated across brief + contextHistory + agendaPrep
    expect(model.recentDecisions.map((d) => d.text)).toEqual([
      'Chốt giá gói triển khai 45 triệu',
      'Tách làm 2 đợt thanh toán',
      'Giữ lịch chốt đơn thứ năm',
    ]);

    // Hidden item must never appear
    expect(allCarryoverItems(model).some((i) => 'title' in i && i.title.includes('bí mật'))).toBe(false);
    // Default selection includes all overdue + top 3 open items
    expect(model.defaultSelectedIds).toEqual([
      'act:item-1',
      'act:ctx-open-1',
      'act:ctx-same-title-distinct-id',
      'act:ctx-unassigned',
    ]);
  });

  it('sorts overdue actions oldest-due first using Vietnam timezone boundaries', () => {
    const brief = makeBrief({
      items: [
        makeSeriesItem({
          id: 'recent-overdue',
          title: 'Gửi biên bản nghiệm thu',
          due: '2026-12-20',
          whenDate: '2026-12-20',
        }),
        makeSeriesItem({
          id: 'oldest-overdue',
          title: 'Xác nhận hợp đồng khung',
          due: '2026-12-15',
          whenDate: '2026-12-15',
        }),
      ],
    });

    // At 2026-12-20T18:30:00Z it is already 2026-12-21 01:30 in Vietnam (+07:00)
    const model = buildCarryoverPrepModel({
      brief,
      nowMs: NOW_UTC_LATE_VN_DEC_21,
      locale: 'vi',
    });

    expect(model.overdueActions.map((i) => ({ id: i.id, daysOverdue: i.daysOverdue }))).toEqual([
      { id: 'act:oldest-overdue', daysOverdue: 6 },
      { id: 'act:recent-overdue', daysOverdue: 1 },
    ]);
  });

  it('extracts deterministic commercial/operational risk signals with decimal money strings and stale backlog threshold', () => {
    const brief = makeBrief({
      items: [
        makeSeriesItem({ id: 'o1', title: 'Việc trễ 1', due: '2026-12-10', assigned: false, whoUserId: null, who: '' }),
        makeSeriesItem({ id: 'o2', title: 'Việc trễ 2', due: '2026-12-12', assigned: false, whoUserId: null, who: '' }),
        makeSeriesItem({ id: 'o3', title: 'Việc trễ 3', due: '2026-12-14', assigned: false, whoUserId: null, who: '' }),
      ],
      receivable: {
        partyId: PARTY_ID,
        openCount: 3,
        overdueCount: 2,
        openTotals: [{ currency: 'VND', amount: '125000000' }],
        overdueTotals: [{ currency: 'VND', amount: '75000000.50' }],
        omittedCurrencyCount: 0,
        oldestOverdueDate: '2026-11-28',
        lastPaidDate: '2026-11-15',
        recentInvoices: [],
      },
      supplier: {
        partyId: PARTY_ID,
        payableCount: 1,
        payableTotals: [{ currency: 'USD', amount: '4200.25' }],
        omittedCurrencyCount: 0,
        oldestPayableDate: '2026-12-01',
        recentBills: [],
      },
      sign: {
        partyId: PARTY_ID,
        contracts: [
          {
            id: ENV_ID,
            title: 'Hợp đồng cung cấp dịch vụ 2026',
            status: 'sent',
            signedCount: 1,
            signerCount: 2,
            expiresAt: '2026-12-23T09:00:00+07:00',
            completedAt: null,
          },
        ],
        obligations: [
          {
            envelopeId: ENV_ID,
            title: 'Phụ lục SLA bảo trì',
            expiryDate: '2026-12-29',
            renewalNoticeDate: null,
            autoRenew: false,
            contractValue: '240000000',
            currency: 'VND',
            pendingCount: 2,
            overdueCount: 1,
            pendingItems: [{ id: 'p1', title: 'Báo cáo tháng', dueDate: '2026-12-15', overdue: true }],
          },
        ],
      },
    });

    const model = buildCarryoverPrepModel({ brief, nowMs: NOW_VN_DEC_20, locale: 'vi' });
    const categories = model.risksAndSignals.map((r) => r.category);
    expect(categories).toEqual([
      'receivable',
      'supplier',
      'esign_overdue',
      'esign_expiring',
      'esign_expiring',
      'stale_backlog',
    ]);

    const receivableRisk = model.risksAndSignals.find((r) => r.category === 'receivable')!;
    expect(receivableRisk.severity).toBe('high');
    expect(receivableRisk.title).toContain('75.000.000,50 VND');
    expect(receivableRisk.title).toContain('28/11/2026');

    const supplierRisk = model.risksAndSignals.find((r) => r.category === 'supplier')!;
    expect(supplierRisk.severity).toBe('high');
    expect(supplierRisk.title).toContain('4.200,25 USD');

    const backlogRisk = model.risksAndSignals.find((r) => r.category === 'stale_backlog')!;
    expect(backlogRisk.severity).toBe('high');
    expect(backlogRisk.title).toContain('3 quá hạn');
    expect(backlogRisk.title).toContain('3 chưa giao');

    // Zero half is omitted when only unassigned items hit the threshold
    const unassignedOnly = buildCarryoverPrepModel({
      brief: makeBrief({
        items: [
          makeSeriesItem({ id: 'u1', title: 'Việc mở 1', due: '2026-12-28', whenDate: '2026-12-28', assigned: false, whoUserId: null, who: '' }),
          makeSeriesItem({ id: 'u2', title: 'Việc mở 2', due: '2026-12-29', whenDate: '2026-12-29', assigned: false, whoUserId: null, who: '' }),
          makeSeriesItem({ id: 'u3', title: 'Việc mở 3', due: '2026-12-30', whenDate: '2026-12-30', assigned: false, whoUserId: null, who: '' }),
        ],
      }),
      nowMs: NOW_VN_DEC_20,
      locale: 'vi',
    });
    const unassignedBacklog = unassignedOnly.risksAndSignals.find((r) => r.category === 'stale_backlog')!;
    expect(unassignedBacklog.title).toContain('3 chưa giao');
    expect(unassignedBacklog.title).not.toContain('0 quá hạn');
    expect(resolveCarryoverTodayDay(NOW_UTC_LATE_VN_DEC_21)).toBe('2026-12-21');
  });

  it('orders contextHistory meetings newest first and falls back default selection to decisions when there are no actions or risks', () => {
    const contextHistory = makeContextHistory({
      meetings: [
        {
          meetingId: MEETING_CTX_2,
          title: 'Họp cũ hơn',
          startedAt: '2026-12-01T02:00:00.000Z',
          matchedScopes: [{ kind: 'deal', targetId: PROJECT_ID, label: 'Deal A' }],
          decisions: ['Quyết định cũ'],
          openItems: [],
        },
        {
          meetingId: MEETING_CTX_1,
          title: 'Họp mới nhất',
          startedAt: '2026-12-18T02:00:00.000Z',
          matchedScopes: [{ kind: 'deal', targetId: PROJECT_ID, label: 'Deal A' }],
          decisions: ['Quyết định mới'],
          openItems: [],
        },
      ],
    });

    const model = buildCarryoverPrepModel({ contextHistory, nowMs: NOW_VN_DEC_20, locale: 'en' });
    expect(model.previousTitle).toBe('Họp mới nhất');
    expect(model.recentDecisions.map((d) => d.text)).toEqual(['Quyết định mới', 'Quyết định cũ']);
    expect(model.defaultSelectedIds).toEqual(model.recentDecisions.map((d) => d.id));
  });

  it('scrubs raw UUIDs from owner labels and respects whoMoved', () => {
    const brief = makeBrief({
      items: [
        makeSeriesItem({
          id: 'uuid-owner',
          title: 'Dọn dữ liệu cũ',
          who: `Lan (${USER_LAN})`,
          whoUserId: null,
        }),
        makeSeriesItem({
          id: 'moved-owner',
          title: 'Bàn giao khách hàng',
          who: 'Cựu nhân viên',
          whoUserId: USER_LAN,
          whoMoved: true,
        }),
      ],
    });
    const model = buildCarryoverPrepModel({ brief, nowMs: NOW_VN_DEC_20, members: MEMBERS });
    expect(model.overdueActions.find((i) => i.id === 'act:uuid-owner')?.owner).toBe('Lan');
    expect(model.overdueActions.find((i) => i.id === 'act:moved-owner')?.owner).toBe('');
  });
});

describe('formatCarryoverAgendaMarkdown & locale helpers (#12886)', () => {
  it('formats Vietnamese and English carryover markdown with zero em dashes', () => {
    const model = buildCarryoverPrepModel({
      brief: makeBrief(),
      nowMs: NOW_VN_DEC_20,
      members: MEMBERS,
      locale: 'vi',
    });
    const items = allCarryoverItems(model);

    const viMd = formatCarryoverAgendaMarkdown(items, {
      locale: 'vi',
      eventTitle: 'Họp giao ban tuần 51',
      previousTitle: 'Họp giao ban tuần 50',
    });
    expect(viMd).toContain('## Chương trình kế thừa: Họp giao ban tuần 51');
    expect(viMd).toContain('Nguồn: Họp giao ban tuần 50');
    expect(viMd).toContain('- [ ] [Quá hạn 2 ngày] Gửi báo giá cập nhật (Chị Lan · Hạn 18/12/2026)');
    expect(viMd).toContain('- Quyết định trước: Chốt giá gói triển khai 45 triệu');
    expect(viMd).not.toContain('\u2014');

    const enMd = formatCarryoverAgendaMarkdown(items, {
      locale: 'en',
      eventTitle: 'Weekly Sync',
      previousTitle: 'Weekly Sync',
    });
    expect(enMd).toContain('## Carryover agenda: Weekly Sync');
    expect(enMd).not.toContain('Source:');
    expect(enMd).toContain('- [ ] [2d overdue] Gửi báo giá cập nhật (Chị Lan · Due 2026-12-18)');
    expect(enMd).not.toContain('\u2014');

    expect(formatCarryoverAgendaMarkdown([])).toBe('');
    expect(resolveCarryoverPrepLocale('en-US')).toBe('en');
    expect(resolveCarryoverPrepLocale('vi-VN')).toBe('vi');
    expect(resolveCarryoverPrepLocale(undefined)).toBe('vi');
    expect(formatCarryoverDay('2026-12-18', 'vi')).toBe('18/12/2026');
    expect(formatCarryoverDay('2026-12-18', 'en')).toBe('2026-12-18');
    expect(getCarryoverPrepCopy('vi').addToNotes).toBe('Đưa vào ghi chú họp');
  });
});

describe('appendCarryoverBlockToNotes (#12886)', () => {
  const sampleBlock = [
    '## Chương trình kế thừa',
    '- [ ] Gửi báo giá cập nhật',
    '- [ ] Chốt danh sách tài khoản test',
  ].join('\n');

  it('appends cleanly to empty and existing notes without clobbering user content', () => {
    const emptyRes = appendCarryoverBlockToNotes('', sampleBlock, NOTES_BODY_MAX);
    expect(emptyRes).toEqual({ kind: 'ok', nextBody: sampleBlock });

    const existing = 'Ghi chú riêng của tôi\n- Khách hỏi tiến độ Q1';
    const appended = appendCarryoverBlockToNotes(existing, sampleBlock, NOTES_BODY_MAX);
    expect(appended.kind).toBe('ok');
    expect(appended.nextBody).toBe(`${existing}\n\n${sampleBlock}`);
  });

  it('is idempotent when the exact paragraph or all lines are already present', () => {
    const once = appendCarryoverBlockToNotes('Ghi chú đầu giờ', sampleBlock, NOTES_BODY_MAX);
    const twice = appendCarryoverBlockToNotes(once.nextBody, sampleBlock, NOTES_BODY_MAX);
    expect(twice).toEqual({ kind: 'already', nextBody: once.nextBody });

    // When heading exists and one new item is added, appends only the new line
    const expanded = `${sampleBlock}\n- [ ] Kiểm tra hợp đồng SLA`;
    const incremental = appendCarryoverBlockToNotes(once.nextBody, expanded, NOTES_BODY_MAX);
    expect(incremental.kind).toBe('ok');
    expect(incremental.nextBody).toBe(`${once.nextBody}\n- [ ] Kiểm tra hợp đồng SLA`);

    // When unrelated user text follows an existing heading, separate appended lines with a blank line
    const withTrailingProse = `${once.nextBody}\n\nGhi chú tự do của người dùng`;
    const separated = appendCarryoverBlockToNotes(withTrailingProse, expanded, NOTES_BODY_MAX);
    expect(separated.kind).toBe('ok');
    expect(separated.nextBody).toBe(`${withTrailingProse}\n\n- [ ] Kiểm tra hợp đồng SLA`);

    // Re-inserting on a later day when overdue day count or due-soon prefix changes still deduplicates cleanly
    const day1 = [
      '## Chương trình kế thừa',
      '- [ ] [Quá hạn 2 ngày] Gửi báo giá cập nhật (Chị Lan · Hạn 18/12/2026)',
      '- [ ] [Sắp đến hạn] Chốt danh sách tài khoản test (Minh · Hạn 22/12/2026)',
    ].join('\n');
    const day2 = [
      '## Chương trình kế thừa',
      '- [ ] [Quá hạn 3 ngày] Gửi báo giá cập nhật (Chị Lan · Hạn 18/12/2026)',
      '- [ ] [Quá hạn 1 ngày] Chốt danh sách tài khoản test (Minh · Hạn 22/12/2026)',
    ].join('\n');
    expect(appendCarryoverBlockToNotes(day1, day2, NOTES_BODY_MAX)).toEqual({
      kind: 'already',
      nextBody: day1,
    });
  });

  it('counts Unicode code points accurately and refuses writes exceeding NOTES_BODY_MAX without mutating existing body', () => {
    // Each astral emoji is 1 code point (2 UTF-16 code units).
    const existing = '😀'.repeat(10);
    const block = '## Mục\n- [ ] A';
    // existing (10) + '\n\n' (2) + block (14) = 26 code points
    expect(appendCarryoverBlockToNotes(existing, block, 26).kind).toBe('ok');
    const overLimit = appendCarryoverBlockToNotes(existing, block, 25);
    expect(overLimit).toEqual({ kind: 'full', nextBody: existing });
  });
});

describe('scoped sessionStorage carryover handoff (#12886)', () => {
  it('builds strictly scoped keys and rejects unsafe segments', () => {
    expect(
      buildCarryoverHandoffKey({ orgSlug: 'acme-vn', userId: USER_LAN, agendaId: AGENDA_ID }),
    ).toBe(`${CARRYOVER_HANDOFF_PREFIX}acme-vn:${USER_LAN}:${AGENDA_ID}`);
    expect(buildCarryoverHandoffKey({ orgSlug: '../evil', userId: USER_LAN, agendaId: AGENDA_ID })).toBeNull();
    expect(buildCarryoverHandoffKey({ orgSlug: 'acme:other', userId: USER_LAN, agendaId: AGENDA_ID })).toBeNull();
    expect(buildCarryoverHandoffKey({ orgSlug: 'acme', userId: '', agendaId: AGENDA_ID })).toBeNull();
  });

  it('saves, reads, enforces org/user/agenda isolation, expires after 15 min, and clears cleanly', () => {
    const { storage, map } = createMemoryStorage();
    const baseMs = 1_766_200_000_000;
    const saved = savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      eventTitle: 'Họp giao ban tuần 51',
      markdown: '## Chương trình kế thừa\n- [ ] Gửi báo giá',
      itemCount: 1,
      nowMs: baseMs,
      storage,
    });
    expect(saved).toBe(true);

    // Same scope within TTL succeeds
    const loaded = readPendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      nowMs: baseMs + 5 * 60_000,
      storage,
    });
    expect(loaded).toMatchObject({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      eventTitle: 'Họp giao ban tuần 51',
      itemCount: 1,
    });

    // Different org, user, or agenda returns null
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'other-org', userId: USER_LAN, agendaId: AGENDA_ID, nowMs: baseMs, storage }),
    ).toBeNull();
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_MINH, agendaId: AGENDA_ID, nowMs: baseMs, storage }),
    ).toBeNull();

    // Tampered payload whose inner orgSlug mismatches the key is rejected
    const key = buildCarryoverHandoffKey({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID })!;
    const raw = JSON.parse(map.get(key)!) as Record<string, unknown>;
    map.set(key, JSON.stringify({ ...raw, orgSlug: 'hijacked' }));
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID, nowMs: baseMs, storage }),
    ).toBeNull();

    // Restore valid entry and verify TTL expiration + auto-eviction
    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      markdown: '## Chương trình kế thừa\n- [ ] Gửi báo giá',
      itemCount: 1,
      nowMs: baseMs,
      storage,
    });
    expect(
      readPendingCarryoverAgenda({
        orgSlug: 'acme',
        userId: USER_LAN,
        agendaId: AGENDA_ID,
        nowMs: baseMs + CARRYOVER_HANDOFF_TTL_MS + 1,
        storage,
      }),
    ).toBeNull();
    expect(map.has(key)).toBe(false);

    // Corrupt JSON is evicted safely
    map.set(key, '{not-json');
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID, nowMs: baseMs, storage }),
    ).toBeNull();
    expect(map.has(key)).toBe(false);

    // Explicit clear removes the entry
    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      markdown: '## Chương trình kế thừa\n- [ ] Gửi báo giá',
      itemCount: 1,
      nowMs: baseMs,
      storage,
    });
    clearPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID, storage });
    expect(map.has(key)).toBe(false);

    // clearAllPendingCarryoverAgendas removes only ludy:carryover:* keys and leaves unrelated keys intact
    const enumerableStorage = {
      ...storage,
      get length() {
        return map.size;
      },
      key: (index: number) => Array.from(map.keys())[index] ?? null,
    };
    map.set('unrelated:key', 'keep-me');
    savePendingCarryoverAgenda({
      orgSlug: 'acme',
      userId: USER_LAN,
      agendaId: AGENDA_ID,
      markdown: '## Chương trình kế thừa\n- [ ] Gửi báo giá',
      itemCount: 1,
      nowMs: baseMs,
      storage: enumerableStorage,
    });
    clearAllPendingCarryoverAgendas(enumerableStorage);
    expect(map.has(key)).toBe(false);
    expect(map.get('unrelated:key')).toBe('keep-me');
  });

  it('degrades safely when storage throws', () => {
    const blocked = createMemoryStorage({ throwOnGet: true, throwOnSet: true }).storage;
    expect(
      savePendingCarryoverAgenda({
        orgSlug: 'acme',
        userId: USER_LAN,
        agendaId: AGENDA_ID,
        markdown: '## Chương trình\n- [ ] Test',
        itemCount: 1,
        storage: blocked,
      }),
    ).toBe(false);
    expect(
      readPendingCarryoverAgenda({ orgSlug: 'acme', userId: USER_LAN, agendaId: AGENDA_ID, storage: blocked }),
    ).toBeNull();
  });
});
