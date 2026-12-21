// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening meeting-recap-digest-workbench helpers (#11427):
// NFC and full invisible-char hygiene, bare/embedded UUID and em-dash scrubbing,
// runtime input and iterable deduplication guards, strict ISO date validation,
// and crash-safe restricted-DOM execCopyFallback.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ActionItemView,
  BriefFacts,
  BriefLine,
  DigestFacts,
  MeetingResults,
  SeriesOpenItem,
} from '@ludy/kernel-contract';
import {
  briefFactDomId,
  countBriefSections,
  countDigestSummary,
  countSelectedAgendaItems,
  execCopyFallback,
  filterDigestMeetings,
  formatFilteredDigestPlainText,
  getQuickShareReadiness,
  isBriefSectionVisible,
  selectNextMeetingAgendaItems,
  type FilterDigestOptions,
  type FilteredDigestMeeting,
  type FormatFilteredDigestOptions,
} from '../src/lib/meeting-recap-digest-workbench.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_NAM = '33333333-3333-4333-8333-333333333333';
const EMBEDDED_UUID = '550e8400-e29b-41d4-a716-446655440000';
const SECOND_UUID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';

const makeOpenItem = (over: Partial<SeriesOpenItem> = {}): SeriesOpenItem => ({
  id: 'i1',
  title: 'Gửi báo giá cập nhật',
  who: 'Lan',
  whoUserId: USER_LAN,
  assigneeSeat: null,
  when: 'thứ sáu',
  whenDate: '2026-12-19',
  assigned: true,
  taskStatus: 'in_progress',
  due: '2026-12-20T00:00:00.000Z',
  ...over,
});

const makeDigest = (over: Partial<DigestFacts> = {}): DigestFacts => ({
  days: 7,
  meetings: [
    {
      meetingId: 'm-1',
      title: 'Họp giao ban tuần',
      startedAt: '2026-12-15T02:00:00.000Z',
      decisions: ['Chốt lịch phát hành tháng 1'],
      items: [makeOpenItem({ id: 'i1', title: 'Gửi báo giá Á Châu', whoUserId: USER_LAN, who: 'Lan' })],
    },
  ],
  cut: false,
  empty: false,
  ...over,
});

const makeActionItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: 'item-1',
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá bản mới',
  who: 'Lan',
  whoUserId: USER_LAN,
  when: 'Thứ Sáu',
  whenDate: '2026-12-18',
  transcriptSeconds: 120,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
  ...over,
});

const makeResults = (over: Partial<MeetingResults> = {}): MeetingResults => ({
  meetingId: 'm-qs-1',
  isRecorder: true,
  published: {
    id: 'res-pub',
    feature: 'manual',
    stage: 'published',
    summary: 'Đã chốt kế hoạch Q1.',
    decisions: ['Chốt ngân sách pilot'],
    tainted: false,
    updatedAt: '2026-12-18T03:00:00.000Z',
  },
  draft: null,
  items: [makeActionItem()],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
  ...over,
});

describe('meeting-recap-digest-workbench hardening (#11427)', () => {
  describe('1. NFC normalization and full invisible-character hygiene', () => {
    it('normalizes NFD Vietnamese to NFC and strips Cf, Cc, lone surrogates, Hangul/CGJ/Tag/interlinear fillers', () => {
      const nfdTitle = 'Ho\u0323p tua\u0302\u0300n\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFA\uFFFB\u{E0000}\u{E0020}\u{E007F}';
      const nfdDecision = 'Cho\u0302\u0301t gia\u0301\u200B\u034F\n  Be\u200B\u0302n A\u3164\u{E0001} \uD83C\uDF89';
      const nfdItemTitle = 'Gu\u031B\u0309i ba\u0301o gia\u0301\u0007\uD800\u115F\uFFA0 cho kha\u0301ch';
      const nfdMemberName = 'Chi\u0323\u034F Lan\u180E\u{E007F}';

      const digest = makeDigest({
        meetings: [
          {
            meetingId: 'm-nfc',
            title: nfdTitle,
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: [
              '\u200B\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFA\uFFFB\u{E0000}\u{E007F}',
              nfdDecision,
            ],
            items: [
              makeOpenItem({
                id: 'i-nfc',
                title: nfdItemTitle,
                whoUserId: USER_LAN,
                who: 'Fallback',
                due: null,
                whenDate: '2026-12-20',
              }),
            ],
          },
        ],
      });

      const members = [{ userId: USER_LAN, displayName: nfdMemberName, email: 'lan@example.com' }];
      const filtered = filterDigestMeetings(digest, { kind: 'all', members });
      const text = formatFilteredDigestPlainText(7, filtered.meetings, { locale: 'vi', members });

      expect(text).toBe(text.normalize('NFC'));
      expect(text).toContain('1. Họp tuần (15/12/2026)');
      expect(text).not.toContain('- [1] Đã chốt:');
      expect(text).toContain('- [2] Đã chốt: Chốt giá\n  Bên A 🎉');
      expect(text).toContain('- [3] Còn dở: Gửi báo giá cho khách (Chị Lan | Đang làm | Hạn: 20/12/2026)');
      expect(text).not.toMatch(/[\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u);
    });

    it('treats invisible-only search queries as empty in filterDigestMeetings and matches NFD/obfuscated text', () => {
      const digest = makeDigest();
      const members = [{ userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }];

      const invisibleQueries = [
        '\u200B\u200C\u200D\uFEFF',
        '\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFA\uFFFB',
        '\u{E0000}\u{E0001}\u{E0020}\u{E007F}',
        '  \u202E\u0007\uD800\u2028\t  ',
      ];
      for (const query of invisibleQueries) {
        const res = filterDigestMeetings(digest, { kind: 'all', query, members });
        expect(res.totalFacts).toBe(2);
        expect(res.visibleFacts).toBe(2);
        expect(res.meetings).toHaveLength(1);
      }

      // NFD query with embedded invisible chars still matches NFC owner and title.
      const nfdQuery = filterDigestMeetings(digest, {
        kind: 'all',
        query: 'chi\u0323\u034F la\u200Bn\u{E0020}',
        members,
      });
      expect(nfdQuery.visibleFacts).toBe(1);
      expect(nfdQuery.meetings[0]?.items[0]?.n).toBe(2);
    });

    it('rejects invisible-only summary and decisions in getQuickShareReadiness', () => {
      const invisibleOnly = '\u200B\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFA\uFFFB\u{E0000}\u{E007F}';
      const pub = getQuickShareReadiness(
        makeResults({
          published: {
            id: 'res-pub',
            feature: 'manual',
            stage: 'published',
            summary: `  ${invisibleOnly}  `,
            decisions: [invisibleOnly, '   \u202E\uD800  ', 'Chốt ngân sách'],
            tainted: false,
            updatedAt: '2026-12-18T03:00:00.000Z',
          },
          items: [makeActionItem({ stage: 'published' })],
        }),
      );
      expect(pub).toEqual({
        stage: 'published',
        decisionCount: 1,
        itemCount: 1,
        hasSummary: false,
      });

      const draft = getQuickShareReadiness(
        makeResults({
          published: null,
          draft: {
            id: 'res-draft',
            feature: 'manual',
            stage: 'draft',
            summary: invisibleOnly,
            decisions: [invisibleOnly],
            tainted: false,
            updatedAt: '2026-12-18T03:00:00.000Z',
          },
          items: [makeActionItem({ stage: 'draft' })],
        }),
      );
      expect(draft).toEqual({
        stage: 'draft',
        decisionCount: 0,
        itemCount: 1,
        hasSummary: false,
      });
    });
  });

  describe('2. UUID and em-dash scrubbing in plain-text digest copy and owner resolution', () => {
    it('strips invisible chars before matching userId and member.userId', () => {
      const members = [
        {
          userId: `\u200B ${USER_LAN.toUpperCase()}\u034F\u{E0020}`,
          displayName: 'Chị Lan',
          email: 'lan@example.com',
        },
      ];
      const digest = makeDigest({
        meetings: [
          {
            meetingId: 'm-id',
            title: 'Họp định kỳ',
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: [],
            items: [
              makeOpenItem({
                id: 'i-invis-id',
                title: 'Gửi hợp đồng',
                whoUserId: ` 22222222\u200B-2222-\u31644222-8222-\uFEFF222222222222 `,
                who: 'Fallback Lan',
                due: null,
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-empty-invis-id',
                title: 'Chuẩn bị tài liệu',
                whoUserId: '\u200B\u034F\u3164',
                who: 'Minh',
                assigneeSeat: 'Kế toán',
                due: null,
                whenDate: null,
              }),
            ],
          },
        ],
      });

      const filtered = filterDigestMeetings(digest, { kind: 'open', query: 'chi lan', members });
      expect(filtered.visibleFacts).toBe(1);
      expect(filtered.meetings[0]?.items[0]?.n).toBe(1);

      const allFiltered = filterDigestMeetings(digest, { kind: 'all', members });
      const text = formatFilteredDigestPlainText(7, allFiltered.meetings, { locale: 'vi', members });
      expect(text).toContain('- [1] Còn dở: Gửi hợp đồng (Chị Lan | Đang làm)');
      expect(text).toContain('- [2] Còn dở: Chuẩn bị tài liệu (Kế toán | Đang làm)');
    });

    it('scrubs bare, embedded, obfuscated, parenthesized, and bracketed UUIDs and replaces em dashes everywhere', () => {
      const obfuscatedUuid = '550e8400\u034F-e29b\u{E0001}-41d4-\u3164a716-\uFFF9446655440000';
      const nestedSplitUuid = `550e8400-e29b-${USER_NAM}41d4-a716-446655440000`;
      const members = [
        {
          userId: USER_LAN,
          displayName: `Chị Lan (${USER_LAN}) \u2014 Kế toán [${EMBEDDED_UUID}]`,
          email: 'lan@example.com',
        },
        {
          userId: USER_NAM,
          displayName: USER_NAM,
          email: `nam\u2014sales@example.com (${SECOND_UUID})`,
        },
      ];

      const digest = makeDigest({
        meetings: [
          {
            meetingId: SECOND_UUID,
            title: `Họp Q4\u2014Khách hàng ([${EMBEDDED_UUID}, ${SECOND_UUID}]) fn()`,
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: [
              `Chốt giá\u2014gói A ref${EMBEDDED_UUID} [${SECOND_UUID}]`,
              `${EMBEDDED_UUID}`,
              `Kiểm tra ${obfuscatedUuid}\n  Ghi chú\u2014chi tiết ${nestedSplitUuid}`,
            ],
            items: [
              makeOpenItem({
                id: 'i-scrub-1',
                title: `Gửi báo giá\u2014bản cuối id${EMBEDDED_UUID} (${SECOND_UUID})`,
                whoUserId: USER_LAN,
                who: USER_LAN,
                assigned: true,
                taskStatus: `custom\u2014status [${EMBEDDED_UUID}]` as unknown as SeriesOpenItem['taskStatus'],
                due: null,
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-scrub-2',
                title: 'Rà soát điều khoản',
                whoUserId: USER_NAM,
                who: 'Fallback Nam',
                assigned: false,
                taskStatus: null,
                due: null,
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-scrub-3',
                title: 'Xác nhận lịch hẹn',
                whoUserId: null,
                who: `Anh Bình\u2014Kinh doanh [${USER_LAN}]`,
                assigneeSeat: `(${EMBEDDED_UUID})`,
                assigned: false,
                taskStatus: null,
                due: null,
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-scrub-empty-title',
                title: `[${EMBEDDED_UUID}]`,
                whoUserId: null,
                who: 'Lan',
                due: null,
                whenDate: null,
              }),
            ],
          },
          {
            meetingId: 'm-uuid-title',
            title: `(${SECOND_UUID})`,
            startedAt: '2026-12-16T02:00:00.000Z',
            decisions: ['Giữ nguyên tiến độ'],
            items: [],
          },
        ],
      });

      const filtered = filterDigestMeetings(digest, { kind: 'all', members });
      const text = formatFilteredDigestPlainText(7, filtered.meetings, { locale: 'vi', members });

      expect(text).toContain('1. Họp Q4 - Khách hàng fn() (15/12/2026)');
      expect(text).toContain('- [1] Đã chốt: Chốt giá - gói A ref');
      expect(text).not.toContain('- [2] Đã chốt:');
      expect(text).toContain('- [3] Đã chốt: Kiểm tra\n  Ghi chú - chi tiết');
      expect(text).toContain(
        '- [4] Còn dở: Gửi báo giá - bản cuối id (Chị Lan - Kế toán | custom - status)',
      );
      expect(text).toContain('- [5] Còn dở: Rà soát điều khoản (nam - sales@example.com | Chưa giao)');
      expect(text).toContain('- [6] Còn dở: Xác nhận lịch hẹn (Anh Bình - Kinh doanh | Chưa giao)');
      expect(text).not.toContain('- [7] Còn dở:');
      expect(text).toContain('2. Cuộc họp (16/12/2026)');

      expect(text).not.toContain(USER_LAN);
      expect(text).not.toContain(USER_NAM);
      expect(text).not.toContain(EMBEDDED_UUID);
      expect(text).not.toContain(SECOND_UUID);
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      for (const line of text.split('\n')) {
        expect(line.endsWith(' ')).toBe(false);
      }
    });
  });

  describe('3. Runtime input, invalid fact number, and iterable deduplication guards', () => {
    it('guards countBriefSections, countDigestSummary, filterDigestMeetings, and isBriefSectionVisible against malformed inputs', () => {
      const zeroBrief = {
        all: 0,
        decisions: 0,
        items: 0,
        commercial: 0,
        sectionCount: 0,
        triageGroupCount: 0,
      };
      expect(countBriefSections(null as unknown as BriefFacts)).toEqual(zeroBrief);
      expect(countBriefSections(undefined as unknown as BriefFacts)).toEqual(zeroBrief);
      expect(countBriefSections('bad' as unknown as BriefFacts)).toEqual(zeroBrief);
      expect(countBriefSections([] as unknown as BriefFacts)).toEqual(zeroBrief);
      expect(
        countBriefSections(
          {
            previous: { meetingId: 'm1', title: 'T', startedAt: '2026-12-15T02:00:00.000Z' },
            decisions: ['Chốt giá'],
            items: null,
            deals: undefined,
          } as unknown as BriefFacts,
        ),
      ).toEqual({
        all: 1,
        decisions: 1,
        items: 0,
        commercial: 0,
        sectionCount: 1,
        triageGroupCount: 1,
      });
      expect(
        countBriefSections(
          { supplier: null, receivable: null, sign: null } as unknown as BriefFacts,
          [null, undefined, 'bad', { kind: 'decision' }] as unknown as BriefLine[],
        ),
      ).toEqual({
        all: 1,
        decisions: 1,
        items: 0,
        commercial: 0,
        sectionCount: 1,
        triageGroupCount: 1,
      });
      expect(
        countBriefSections(
          { supplier: null, receivable: null, sign: null } as unknown as BriefFacts,
          'not-an-array' as unknown as BriefLine[],
        ),
      ).toEqual(zeroBrief);

      expect(isBriefSectionVisible('deals', 'unknown' as unknown as 'all')).toBe(false);
      expect(briefFactDomId(null as unknown as string, Number.NaN)).toBe('brief-fact-brief-0');

      expect(countDigestSummary(null as unknown as DigestFacts)).toEqual({
        meetings: 0,
        decisions: 0,
        open: 0,
        total: 0,
      });
      expect(countDigestSummary('bad' as unknown as DigestFacts)).toEqual({
        meetings: 0,
        decisions: 0,
        open: 0,
        total: 0,
      });

      expect(filterDigestMeetings(null as unknown as DigestFacts, null as unknown as FilterDigestOptions)).toEqual({
        meetings: [],
        visibleFacts: 0,
        totalFacts: 0,
      });
      const withNullOptions = filterDigestMeetings(makeDigest(), null as unknown as FilterDigestOptions);
      expect(withNullOptions.visibleFacts).toBe(2);
      expect(withNullOptions.totalFacts).toBe(2);
    });

    it('guards formatFilteredDigestPlainText against nullish options/entries and invalid fact numbers', () => {
      expect(formatFilteredDigestPlainText(7, null as unknown as FilteredDigestMeeting[])).toBe('');
      expect(formatFilteredDigestPlainText(7, 'bad' as unknown as FilteredDigestMeeting[])).toBe('');

      const malformedEntries: FilteredDigestMeeting[] = [
        null as unknown as FilteredDigestMeeting,
        {
          meeting: null as unknown as FilteredDigestMeeting['meeting'],
          decisions: [{ n: 1, text: 'Skipped' }],
          items: [],
        },
        {
          meeting: {
            meetingId: 'm-n',
            title: 'Họp kiểm thử số dòng',
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: [],
            items: [],
          },
          decisions: [
            null as unknown as FilteredDigestMeeting['decisions'][number],
            { n: Number.NaN, text: 'Quyết định NaN' },
            { n: -1, text: 'Quyết định âm' },
            { n: 0, text: 'Quyết định không' },
            { n: 0.9, text: 'Quyết định phân số nhỏ' },
            { n: Number.POSITIVE_INFINITY, text: 'Quyết định vô cực' },
            { n: '3' as unknown as number, text: 'Quyết định chuỗi' },
            { n: 2.8, text: 'Quyết định hợp lệ' },
          ],
          items: [
            null as unknown as FilteredDigestMeeting['items'][number],
            { n: Number.NaN, item: makeOpenItem({ id: 'bad-n-1', title: 'Việc NaN', due: null, whenDate: null }) },
            { n: -4, item: makeOpenItem({ id: 'bad-n-2', title: 'Việc âm', due: null, whenDate: null }) },
            { n: 5, item: makeOpenItem({ id: 'ok-n', title: 'Việc hợp lệ', due: null, whenDate: null }) },
          ],
        },
      ];

      const out = formatFilteredDigestPlainText(
        7,
        malformedEntries,
        null as unknown as FormatFilteredDigestOptions,
      );

      expect(out).toContain('- Đã chốt: Quyết định NaN');
      expect(out).toContain('- Đã chốt: Quyết định âm');
      expect(out).toContain('- Đã chốt: Quyết định không');
      expect(out).toContain('- Đã chốt: Quyết định phân số nhỏ');
      expect(out).toContain('- Đã chốt: Quyết định vô cực');
      expect(out).toContain('- Đã chốt: Quyết định chuỗi');
      expect(out).toContain('- [2] Đã chốt: Quyết định hợp lệ');
      expect(out).toContain('- Còn dở: Việc NaN (Lan | Đang làm)');
      expect(out).toContain('- Còn dở: Việc âm (Lan | Đang làm)');
      expect(out).toContain('- [5] Còn dở: Việc hợp lệ (Lan | Đang làm)');
      expect(out).not.toContain('[NaN]');
      expect(out).not.toContain('[-1]');
      expect(out).not.toContain('[-4]');
      expect(out).not.toContain('[0]');
      expect(out).not.toContain('[0.9]');
      expect(out).not.toContain('[Infinity]');
      expect(out).not.toContain('[2.8]');
    });

    it('deduplicates excluded indices in custom iterables and guards selectNextMeetingAgendaItems and getQuickShareReadiness', () => {
      const duplicateIterable = {
        *[Symbol.iterator]() {
          yield 0;
          yield 0;
          yield 1;
          yield 1;
          yield 1;
          yield -1;
          yield 99;
          yield 1.5;
          yield Number.NaN;
        },
      } as unknown as ReadonlySet<number>;

      expect(countSelectedAgendaItems(3, duplicateIterable)).toEqual({
        selected: 1,
        total: 3,
        allSelected: false,
      });
      expect(countSelectedAgendaItems(3, [0, 0, 0] as unknown as ReadonlySet<number>)).toEqual({
        selected: 2,
        total: 3,
        allSelected: false,
      });
      expect(countSelectedAgendaItems(3, null as unknown as ReadonlySet<number>)).toEqual({
        selected: 3,
        total: 3,
        allSelected: true,
      });
      expect(
        countSelectedAgendaItems(3, {
          [Symbol.iterator]() {
            throw new Error('broken iterator');
          },
        } as unknown as ReadonlySet<number>),
      ).toEqual({
        selected: 3,
        total: 3,
        allSelected: true,
      });

      expect(selectNextMeetingAgendaItems(null as unknown as string[], new Set())).toEqual([]);
      expect(selectNextMeetingAgendaItems(undefined as unknown as string[], new Set([0]))).toEqual([]);
      expect(selectNextMeetingAgendaItems(['A', 'B', 'C'], null as unknown as ReadonlySet<number>)).toEqual([
        'A',
        'B',
        'C',
      ]);
      expect(selectNextMeetingAgendaItems(['A', 'B', 'C'], duplicateIterable)).toEqual(['C']);
      expect(
        selectNextMeetingAgendaItems(['A', 'B', 'C'], {
          has: (idx: number) => idx === 1,
        } as unknown as ReadonlySet<number>),
      ).toEqual(['A', 'C']);

      expect(getQuickShareReadiness(null as unknown as MeetingResults)).toEqual({
        stage: 'draft',
        decisionCount: 0,
        itemCount: 0,
        hasSummary: false,
      });
      expect(getQuickShareReadiness(undefined as unknown as MeetingResults)).toEqual({
        stage: 'draft',
        decisionCount: 0,
        itemCount: 0,
        hasSummary: false,
      });
      expect(
        getQuickShareReadiness({
          published: undefined,
          draft: { summary: 123, decisions: [null, 42, 'Chốt giá'] },
          items: [null, 'bad', { stage: 'draft' }],
        } as unknown as MeetingResults),
      ).toEqual({
        stage: 'draft',
        decisionCount: 1,
        itemCount: 1,
        hasSummary: false,
      });
    });
  });

  describe('4. Strict calendar date validation without JS Date rollover', () => {
    it('rejects impossible ISO date prefixes in startedAt, item.due, and item.whenDate while preserving valid dates and VN timezone conversion', () => {
      const digest = makeDigest({
        meetings: [
          {
            meetingId: 'm-impossible-date',
            title: 'Họp ngày không hợp lệ',
            startedAt: '2026-02-31T10:00:00Z',
            decisions: [],
            items: [
              makeOpenItem({
                id: 'i-feb-31-ts',
                title: 'Việc hạn Feb 31 timestamp',
                due: '2026-02-31T10:00:00Z',
                whenDate: '2026-12-19',
              }),
              makeOpenItem({
                id: 'i-feb-31-day',
                title: 'Việc hạn Feb 31 day',
                due: '2026-02-31',
                whenDate: '2026-12-19',
              }),
              makeOpenItem({
                id: 'i-non-leap',
                title: 'Việc năm không nhuận',
                due: '2026-02-29T00:00:00Z',
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-apr-31',
                title: 'Việc tháng tư 31 ngày',
                due: '2026-04-31 09:00:00+07:00',
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-non-iso',
                title: 'Việc định dạng không chuẩn',
                due: 'Feb 31 2026',
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-valid-leap',
                title: 'Việc năm nhuận hợp lệ',
                due: '2028-02-29T01:00:00Z',
                whenDate: null,
              }),
              makeOpenItem({
                id: 'i-vn-tz',
                title: 'Việc đổi ngày múi giờ VN',
                due: '2026-12-19T18:00:00.000Z',
                whenDate: null,
              }),
            ],
          },
          {
            meetingId: 'm-impossible-day-only',
            title: 'Họp ngày Feb 31 ngắn',
            startedAt: '2026-02-31',
            decisions: ['Giữ lịch họp'],
            items: [],
          },
        ],
      });

      const filtered = filterDigestMeetings(digest, { kind: 'all' });
      const viOut = formatFilteredDigestPlainText(7, filtered.meetings, { locale: 'vi' });

      expect(viOut).toContain('1. Họp ngày không hợp lệ\n');
      expect(viOut).toContain('2. Họp ngày Feb 31 ngắn\n');
      expect(viOut).toContain('- [1] Còn dở: Việc hạn Feb 31 timestamp (Lan | Đang làm)');
      expect(viOut).toContain('- [2] Còn dở: Việc hạn Feb 31 day (Lan | Đang làm)');
      expect(viOut).toContain('- [3] Còn dở: Việc năm không nhuận (Lan | Đang làm)');
      expect(viOut).toContain('- [4] Còn dở: Việc tháng tư 31 ngày (Lan | Đang làm)');
      expect(viOut).toContain('- [5] Còn dở: Việc định dạng không chuẩn (Lan | Đang làm)');
      expect(viOut).toContain('- [6] Còn dở: Việc năm nhuận hợp lệ (Lan | Đang làm | Hạn: 29/02/2028)');
      expect(viOut).toContain('- [7] Còn dở: Việc đổi ngày múi giờ VN (Lan | Đang làm | Hạn: 20/12/2026)');

      expect(viOut).not.toContain('03/03/2026');
      expect(viOut).not.toContain('01/03/2026');
      expect(viOut).not.toContain('01/05/2026');
      expect(viOut).not.toContain('19/12/2026');
      expect(viOut).not.toContain('31/02/2026');

      const enOut = formatFilteredDigestPlainText(7, filtered.meetings, { locale: 'en' });
      expect(enOut).toContain('Due: 2028-02-29');
      expect(enOut).toContain('Due: 2026-12-20');
      expect(enOut).not.toContain('2026-03-03');
      expect(enOut).not.toContain('2026-03-01');
      expect(enOut).not.toContain('2026-05-01');
    });
  });

  describe('5. Crash-safe execCopyFallback in restricted and sandboxed DOMs', () => {
    const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');

    function setMockDocument(mockDoc: unknown): void {
      Object.defineProperty(globalThis, 'document', {
        value: mockDoc,
        configurable: true,
        writable: true,
      });
    }

    afterEach(() => {
      if (originalDocumentDescriptor) {
        Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    });

    it('returns false without throwing when document.activeElement or document.createElement throws', () => {
      setMockDocument({
        execCommand: vi.fn(() => true),
        body: { appendChild: vi.fn() },
        createElement: vi.fn(),
        get activeElement() {
          throw new Error('SecurityError: restricted activeElement');
        },
      });
      expect(execCopyFallback('Nội dung cần sao chép')).toBe(false);

      setMockDocument({
        execCommand: vi.fn(() => true),
        body: { appendChild: vi.fn() },
        activeElement: null,
        createElement: vi.fn(() => {
          throw new Error('SecurityError: createElement blocked');
        }),
      });
      expect(execCopyFallback('Nội dung cần sao chép')).toBe(false);

      setMockDocument({
        execCommand: vi.fn(() => true),
        body: { appendChild: vi.fn() },
        activeElement: null,
        createElement: vi.fn(() => null),
      });
      expect(execCopyFallback('Nội dung cần sao chép')).toBe(false);
    });

    it('returns false cleanly when document getters or temporary textarea configuration throw', () => {
      setMockDocument({
        get execCommand() {
          throw new Error('execCommand getter blocked');
        },
      });
      expect(execCopyFallback('Nội dung')).toBe(false);

      setMockDocument({
        execCommand: vi.fn(() => true),
        createElement: vi.fn(),
        get body() {
          throw new Error('body getter blocked');
        },
      });
      expect(execCopyFallback('Nội dung')).toBe(false);

      const badTemp = {
        set value(_v: string) {
          throw new Error('readonly textarea blocked');
        },
      };
      setMockDocument({
        execCommand: vi.fn(() => true),
        body: { appendChild: vi.fn() },
        activeElement: null,
        createElement: vi.fn(() => badTemp),
      });
      expect(execCopyFallback('Nội dung')).toBe(false);
    });

    it('cleans up temporary textarea and survives throwing previouslyFocused properties in finally', () => {
      const removeSpy = vi.fn();
      const tempNode = {
        value: '',
        readOnly: false,
        tabIndex: 0,
        style: {} as Record<string, string>,
        setAttribute: vi.fn(),
        focus: vi.fn(),
        select: vi.fn(),
        setSelectionRange: vi.fn(),
        remove: removeSpy,
      };
      const throwingPrevFocus = {
        get isConnected() {
          throw new Error('detached shadow root');
        },
        focus: vi.fn(),
      };
      setMockDocument({
        execCommand: vi.fn(() => true),
        body: { appendChild: vi.fn() },
        activeElement: throwingPrevFocus,
        createElement: vi.fn(() => tempNode),
      });

      expect(execCopyFallback('Biên bản họp')).toBe(true);
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves caller-provided textarea behavior and handles throwing textarea methods cleanly', () => {
      const execCommand = vi.fn(() => true);
      setMockDocument({ execCommand });

      const focus = vi.fn();
      const select = vi.fn();
      const setSelectionRange = vi.fn();
      const goodTextarea = { focus, select, setSelectionRange } as unknown as HTMLTextAreaElement;

      expect(execCopyFallback('Tóm tắt', goodTextarea)).toBe(true);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledTimes(1);
      expect(setSelectionRange).toHaveBeenCalledWith(0, 'Tóm tắt'.length);
      expect(execCommand).toHaveBeenCalledWith('copy');

      const throwingTextarea = {
        focus: vi.fn(),
        select: vi.fn(() => {
          throw new Error('select blocked');
        }),
      } as unknown as HTMLTextAreaElement;
      expect(execCopyFallback('Tóm tắt', throwingTextarea)).toBe(false);

      expect(execCopyFallback(null as unknown as string, goodTextarea)).toBe(false);
      expect(execCopyFallback('', goodTextarea)).toBe(false);
    });
  });
});
