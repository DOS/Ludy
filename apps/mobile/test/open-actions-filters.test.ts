// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for Mobile Meetings Open Actions filters, grouping,
// FlatList key deduplication, contact/URL scrubbing, and Zalo checklist export (#10632).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OpenActionItemRow } from '../src/screens/meetings/model.ts';
import {
  buildOpenActionsFlatListItems,
  countOpenActionsSearchWords,
  DEFAULT_OPEN_ACTIONS_FILTER_STATE,
  formatOpenActionsChecklistForShare,
  groupOpenActionsByMeeting,
  groupOpenActionsByOwner,
  hasActiveOpenActionsFilters,
  hasActiveOpenActionsQueryFilters,
  openActionOwnerMeta,
} from '../src/screens/meetings/open-actions-filters.ts';

const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_2 = '00000000-0000-4000-8000-000000000302';
const ITEM_3 = '00000000-0000-4000-8000-000000000303';
const PARTY_1 = '00000000-0000-4000-8000-000000000401';
const DEAL_1 = '00000000-0000-4000-8000-000000000501';
const PROJECT_1 = '00000000-0000-4000-8000-000000000601';

function makeRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-17T08:00:00.000Z',
    title: 'Gửi báo giá khách hàng',
    who: 'Lan',
    whoUserId: USER_1,
    assigneeSeat: 'Kinh doanh',
    when: 'Thứ 6',
    whenDate: '2026-12-18',
    overdue: false,
    assigned: true,
    taskStatus: 'todo',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...overrides,
  };
}

describe('open-actions-filters hardening (#10632)', () => {
  it('scrubs lone UTF-16 surrogates, Unicode line/paragraph separators, and bidi chars while keeping valid and ZWJ emoji', () => {
    const row = makeRow({
      title: 'Gửi\u2028báo\u2029giá\uD83D \uDC00 cho\u202E khách 😀 👨‍👩‍👧',
      meetingTitle: 'Họp\u2028đầu\u2029tuần\uD83D',
      who: 'L\u202Ean\u200B',
      assigneeSeat: null,
    });

    const checklist = formatOpenActionsChecklistForShare({
      rows: [row],
      groupBy: 'flat',
      locale: 'vi',
    });
    expect(checklist).not.toBeNull();
    expect(checklist).not.toContain('\uFFFD');
    expect(checklist).not.toContain('\u2028');
    expect(checklist).not.toContain('\u2029');
    expect(checklist).not.toContain('\u202E');
    expect(checklist).not.toContain('\u200B');
    expect(checklist).not.toContain('\uD83D ');
    expect(checklist).toContain(
      '- [ ] Gửi báo giá cho khách 😀 👨‍👩‍👧 (Lan | Hạn: 18/12/2026 | Họp đầu tuần)',
    );
  });

  it('scrubs NFKC full-width contacts, bidi-obfuscated contacts, and URLs from checklist owner labels', () => {
    const riskyOwners = [
      '０９０１２３４５６７',
      '＋８４ ９０１ ２３４ ５６７',
      'ｌａｎ＠ｅｘａｍｐｌｅ．ｃｏｍ',
      'lan\u200B@example.com',
      'lan\u200D@example.com',
      '090\u200B123\u200B4567',
      'https://zalo.me/secret',
      'HTTP://evil.example/path',
      'ｈｔｔｐｓ：／／ｅｘａｍｐｌｅ．ｃｏｍ',
      'www.example.com',
      'ｗｗｗ．ｌｕｄｙ．ｖｎ',
      'mailto:lan@example.com',
      'mailto:lan',
      'tel:+84901234567',
      'tel:113',
    ];

    for (const risky of riskyOwners) {
      const row = makeRow({
        id: ITEM_1,
        who: risky,
        whoUserId: null,
        assigneeSeat: null,
        assigned: false,
      });

      const flat = formatOpenActionsChecklistForShare({
        rows: [row],
        groupBy: 'flat',
        locale: 'vi',
      });
      expect(flat, risky).toContain('(Chưa giao |');
      expect(flat, risky).not.toContain(risky);

      const byOwner = formatOpenActionsChecklistForShare({
        rows: [row],
        groupBy: 'owner',
        locale: 'vi',
      });
      expect(byOwner, risky).toContain('\n\nChưa giao\n');
      expect(byOwner, risky).not.toContain(risky);
    }

    // Legitimate owner names (including words ending in "tel:") are preserved
    const safeRows = [
      makeRow({ id: ITEM_1, who: 'Hotel: Minh', whoUserId: null, assigneeSeat: null }),
      makeRow({ id: ITEM_2, who: 'Nhóm 2', whoUserId: null, assigneeSeat: null }),
    ];
    const safeChecklist = formatOpenActionsChecklistForShare({
      rows: safeRows,
      groupBy: 'flat',
      locale: 'vi',
    });
    expect(safeChecklist).toContain('(Hotel: Minh |');
    expect(safeChecklist).toContain('(Nhóm 2 |');

    // Linear-time (zero ReDoS) email scan on large malformed owner string without a dot
    const adversarialOwner = `${'a'.repeat(30000)}@${'b'.repeat(30000)}`;
    const t0 = performance.now();
    const res = formatOpenActionsChecklistForShare({
      rows: [makeRow({ id: ITEM_1, who: adversarialOwner, whoUserId: null, assigneeSeat: null })],
      groupBy: 'flat',
      locale: 'vi',
    });
    const elapsedMs = performance.now() - t0;
    expect(res).toContain(adversarialOwner);
    expect(elapsedMs).toBeLessThan(1500);

    // Owner-mode share merges contact-scrubbed owner groups with unassigned rows into one heading
    const mergedOwnerShare = formatOpenActionsChecklistForShare({
      rows: [
        makeRow({
          id: ITEM_1,
          title: 'Gọi lại khách A',
          who: '０９０１２３４５６７',
          whoUserId: null,
          assigneeSeat: null,
          assigned: false,
        }),
        makeRow({
          id: ITEM_2,
          title: 'Kiểm tra kho B',
          who: '',
          whoUserId: null,
          assigneeSeat: null,
          assigned: false,
        }),
      ],
      groupBy: 'owner',
      locale: 'vi',
    });
    expect(mergedOwnerShare).not.toBeNull();
    expect(mergedOwnerShare?.match(/\n\nChưa giao\n/g)).toHaveLength(1);
    expect(mergedOwnerShare).toContain('Gọi lại khách A');
    expect(mergedOwnerShare).toContain('Kiểm tra kho B');
  });

  it('normalizes NFD/NFC Vietnamese text, case, and control/bidi chars in countOpenActionsSearchWords', () => {
    expect(countOpenActionsSearchWords('Hoà Hoa\u0300 HOÀ')).toBe(1);
    expect(countOpenActionsSearchWords('báo\u200B giá\u2028báo\u202E giá')).toBe(2);
    expect(countOpenActionsSearchWords('\u200B\u202E\u0000\u2028\u2029   ')).toBe(0);
    expect(countOpenActionsSearchWords(null)).toBe(0);

    // Words beyond OPEN_ACTIONS_SEARCH_MAX (200 code units) align with normalizeOpenActionsSearchQuery truncation
    expect(countOpenActionsSearchWords(`${'a'.repeat(199)} extra1 extra2 extra3`)).toBe(1);
    // 198 'a' + ' ' + 'e' fits in 200 code units, producing 2 tokens while ignoring later words
    expect(countOpenActionsSearchWords(`${'a'.repeat(198)} extra1 extra2 extra3`)).toBe(2);
  });

  it('ignores blank or whitespace-only entity filter IDs in hasActiveOpenActionsQueryFilters', () => {
    const blankIds = {
      ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
      partyId: '   ',
      dealId: '',
      projectId: '\t\n ',
    };
    expect(hasActiveOpenActionsQueryFilters(blankIds)).toBe(false);
    expect(hasActiveOpenActionsFilters(blankIds)).toBe(false);

    expect(
      hasActiveOpenActionsQueryFilters({
        ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
        partyId: PARTY_1,
      }),
    ).toBe(true);
    expect(
      hasActiveOpenActionsQueryFilters({
        ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
        dealId: DEAL_1,
      }),
    ).toBe(true);
    expect(
      hasActiveOpenActionsQueryFilters({
        ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
        projectId: PROJECT_1,
      }),
    ).toBe(true);
  });

  it('hardens groupOpenActionsByMeeting against nullish rows, mixed-case UUIDs, control chars, and invalid dates', () => {
    const rows = [
      null as unknown as OpenActionItemRow,
      undefined as unknown as OpenActionItemRow,
      makeRow({ id: ITEM_3, meetingId: '   ' }),
      makeRow({
        id: ITEM_1,
        meetingId: `  ${MEETING_1.toUpperCase()}  `,
        meetingTitle: 'Họp\u2028chốt\u202E đơn',
        heldAt: '2026-02-31T08:00:00.000Z',
      }),
      makeRow({
        id: ITEM_2,
        meetingId: MEETING_1.toLowerCase(),
        meetingTitle: 'Họp chốt đơn',
        heldAt: '2026-12-17T08:00:00.000Z',
      }),
      makeRow({
        id: '00000000-0000-4000-8000-000000000304',
        meetingId: MEETING_2,
        meetingTitle: 'Họp kho',
        heldAt: 'not-a-date',
      }),
    ];

    const groups = groupOpenActionsByMeeting(rows);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      key: `meeting:${MEETING_1}`,
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt đơn',
      heldAt: '2026-12-17T08:00:00.000Z',
    });
    expect(groups[0]?.rows.map((r) => r.id)).toEqual([ITEM_1, ITEM_2]);
    expect(groups[1]).toMatchObject({
      key: `meeting:${MEETING_2}`,
      meetingId: MEETING_2,
      meetingTitle: 'Họp kho',
      heldAt: '',
    });
  });

  it('normalizes whoUserId case and flattens spoken/seat labels in openActionOwnerMeta and groupOpenActionsByOwner', () => {
    const a = openActionOwnerMeta(
      { whoUserId: ` ${USER_1.toUpperCase()} `, who: 'Lan   Nguyễn', assigneeSeat: null },
      'Chưa giao',
    );
    const b = openActionOwnerMeta(
      { whoUserId: USER_1.toLowerCase(), who: 'Lan\u202E Nguyễn\u200B', assigneeSeat: null },
      'Chưa giao',
    );
    expect(a.key).toBe(`user:${USER_1}`);
    expect(a.key).toBe(b.key);
    expect(a.label).toBe('Lan Nguyễn');
    expect(b.label).toBe('Lan Nguyễn');

    const spokenA = openActionOwnerMeta(
      { whoUserId: null, who: 'Nguyễn   Văn  An', assigneeSeat: null },
      'Chưa giao',
    );
    const spokenB = openActionOwnerMeta(
      { whoUserId: null, who: 'Nguyễn\u200B Văn\u202E An', assigneeSeat: null },
      'Chưa giao',
    );
    expect(spokenA.key).toBe(spokenB.key);
    expect(spokenB.label).toBe('Nguyễn Văn An');

    const ownerGroups = groupOpenActionsByOwner(
      [
        null as unknown as OpenActionItemRow,
        makeRow({ id: ITEM_1, whoUserId: USER_1.toUpperCase(), who: '', assigneeSeat: null }),
        makeRow({ id: ITEM_2, whoUserId: USER_1.toLowerCase(), who: 'Lan', assigneeSeat: null }),
        makeRow({ id: ITEM_3, whoUserId: null, who: '', assigneeSeat: 'Kế\u2028toán' }),
      ],
      'Chưa giao',
    );
    expect(ownerGroups).toHaveLength(2);
    expect(ownerGroups[0]?.label).toBe('Lan');
    expect(ownerGroups[0]?.rows.map((r) => r.id)).toEqual([ITEM_1, ITEM_2]);
    expect(ownerGroups[1]?.label).toBe('Kế toán');
  });

  it('deduplicates paginated rows by normalized id and skips blank/nullish rows in buildOpenActionsFlatListItems', () => {
    const rows = [
      null as unknown as OpenActionItemRow,
      makeRow({ id: '   ', title: 'Missing id' }),
      makeRow({ id: '\u200B\u202E', title: 'Control-only id' }),
      makeRow({
        id: ` ${ITEM_1.toUpperCase()} `,
        meetingId: MEETING_1,
        heldAt: 'Phase 1',
        title: 'First occurrence',
        whoUserId: USER_1,
      }),
      makeRow({
        id: ITEM_1.toLowerCase(),
        meetingId: MEETING_1,
        title: 'Duplicate across page boundary',
        whoUserId: USER_1,
      }),
      makeRow({
        id: ITEM_2,
        meetingId: MEETING_2,
        heldAt: '2026-12-17T08:00:00.000Z',
        title: 'Second item',
        whoUserId: USER_2,
        who: 'Nam',
      }),
    ];

    for (const mode of ['flat', 'meeting', 'owner'] as const) {
      const entries = buildOpenActionsFlatListItems(rows, mode, 'vi', 'Chưa giao');
      const keys = entries.map((e) => e.key);
      expect(new Set(keys).size, mode).toBe(keys.length);
      const rowEntries = entries.filter((e) => e.kind === 'row');
      expect(rowEntries, mode).toHaveLength(2);
      expect(rowEntries[0]?.row.title, mode).toBe('First occurrence');
      expect(rowEntries[1]?.row.title, mode).toBe('Second item');
    }

    const meetingEntries = buildOpenActionsFlatListItems(rows, 'meeting', 'vi', 'Chưa giao');
    const firstHeader = meetingEntries.find((e) => e.kind === 'header');
    expect(firstHeader?.kind === 'header' ? firstHeader.subtitle : 'wrong').toBeNull();
    expect(firstHeader?.kind === 'header' ? firstHeader.count : -1).toBe(1);
  });

  it('skips blank-title rows from checklist share and total count, validates Gregorian dates strictly, and sanitizes meeting headings', () => {
    // All blank/nullish rows return null
    expect(
      formatOpenActionsChecklistForShare({
        rows: [
          null as unknown as OpenActionItemRow,
          makeRow({ id: ITEM_1, title: '   \u2028\u200B\uD83D  ' }),
        ],
        groupBy: 'flat',
        locale: 'vi',
      }),
    ).toBeNull();

    const rows = [
      makeRow({ id: '   ', title: 'Missing id should be skipped' }),
      makeRow({ id: ITEM_1, title: '  \u200B\u2028  ', meetingId: MEETING_1 }),
      makeRow({
        id: ITEM_2,
        meetingId: MEETING_1,
        meetingTitle: 'Họp\u2028quý\u202E 1',
        heldAt: '2026-02-31',
        title: 'Kiểm tra ngày không hợp lệ',
        whenDate: '2026-02-31',
        when: 'Cuối\u2028tháng',
      }),
      makeRow({
        id: ITEM_2.toUpperCase(),
        meetingId: MEETING_1,
        title: 'Duplicate row should be deduped',
      }),
      makeRow({
        id: ITEM_3,
        meetingId: MEETING_2,
        meetingTitle: 'Họp năm nhuận',
        heldAt: '2024-02-29',
        title: 'Chốt báo cáo năm nhuận',
        whenDate: '2024-02-29',
        when: 'Thứ 5',
      }),
      makeRow({
        id: '00000000-0000-4000-8000-000000000304',
        meetingId: MEETING_2,
        meetingTitle: 'Họp năm nhuận',
        heldAt: '2024-02-29',
        title: 'Kiểm tra 29/02 năm thường',
        whenDate: '2026-02-29',
        when: 'Đầu tháng 3',
      }),
      makeRow({
        id: '00000000-0000-4000-8000-000000000305',
        meetingId: MEETING_2,
        meetingTitle: 'Họp năm nhuận',
        heldAt: '2024-02-29',
        title: 'Kiểm tra năm hai chữ số',
        whenDate: '0050-01-01',
        when: 'Tuần sau',
      }),
    ];

    const flatVi = formatOpenActionsChecklistForShare({ rows, groupBy: 'flat', locale: 'vi' });
    expect(flatVi).not.toBeNull();
    expect(flatVi).toContain('Danh sách việc mở (4)');
    expect(flatVi).not.toContain('Missing id should be skipped');
    expect(flatVi).not.toContain('- [ ]  ');
    expect(flatVi).not.toContain('Duplicate row should be deduped');
    expect(flatVi).not.toContain('31/02/2026');
    expect(flatVi).toContain('Hạn: Cuối tháng');
    expect(flatVi).toContain('Hạn: 29/02/2024');
    expect(flatVi).not.toContain('29/02/2026');
    expect(flatVi).toContain('Hạn: Đầu tháng 3');
    expect(flatVi).not.toContain('01/01/0050');
    expect(flatVi).toContain('Hạn: Tuần sau');

    const byMeetingEn = formatOpenActionsChecklistForShare({
      rows,
      groupBy: 'meeting',
      locale: 'en',
    });
    expect(byMeetingEn).not.toBeNull();
    expect(byMeetingEn).toContain('Open action items (4)');
    // Invalid heldAt ('2026-02-31') omitted from heading and meetingTitle flattened
    expect(byMeetingEn).toContain('\n\nHọp quý 1\n- [ ] ');
    expect(byMeetingEn).not.toContain('Invalid Date');
    expect(byMeetingEn).not.toContain('(2026-02-31)');
    // Valid leap-year heldAt ('2024-02-29') included in heading
    expect(byMeetingEn).toContain('\n\nHọp năm nhuận (2024-02-29)\n- [ ] ');
  });
});

describe('open-actions-filters Hermes regex safety and state/Unicode hardening (#11191)', () => {
  it('contains zero ES2018 Unicode property escapes, zero regex lookbehinds, and zero em dashes in open-actions-filters.ts', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'open-actions-filters.ts'),
      'utf8',
    );
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    for (const token of forbiddenTokens) {
      expect(src, `open-actions-filters.ts must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toContain('\u2014');
  });

  it('guards nullish/non-object filter states and treats invisible-only entity IDs and search queries as inactive', () => {
    for (const badState of [null, undefined, 42, 'invalid', [], {}]) {
      expect(
        hasActiveOpenActionsQueryFilters(
          badState as unknown as Parameters<typeof hasActiveOpenActionsQueryFilters>[0],
        ),
        String(badState),
      ).toBe(false);
      expect(
        hasActiveOpenActionsFilters(
          badState as unknown as Parameters<typeof hasActiveOpenActionsFilters>[0],
        ),
        String(badState),
      ).toBe(false);
    }

    const invisibleState = {
      ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
      q: '\u200B\u202E\u3164\u2800\u034F\u{E0041}\uD83D',
      partyId: '\u200B\u200D\u3164\uFFA0',
      dealId: '\u0600\u06DD\u{110BD}\u{13430}\u{1BCA0}\u{1D173}',
      projectId: '\u034F\u115F\u1160\u180B\u2800\uFE0F\u{E0100}',
    };
    expect(hasActiveOpenActionsQueryFilters(invisibleState)).toBe(false);
    expect(hasActiveOpenActionsFilters(invisibleState)).toBe(false);
  });

  it('strips invisible fillers, extended Cf controls, and variation selectors while normalizing Vietnamese NFD to NFC', () => {
    const noise =
      '\u034F\u0600\u06DD\u070F\u0890\u08E2\u115F\u1160\u180B\u2800\u3164\uFE0F\uFFA0' +
      '\u{110BD}\u{110CD}\u{13430}\u{1BCA0}\u{1D173}\u{E0041}\u{E0100}';
    const nfdTitle = 'Gửi hợp đồng quý 4'.normalize('NFD');
    const nfdMeeting = 'Họp giao ban'.normalize('NFD');
    const nfdOwner = 'Nguyễn Thị Lan'.normalize('NFD');

    const rows = [
      makeRow({
        id: ITEM_1,
        meetingId: MEETING_1,
        meetingTitle: `${noise}${nfdMeeting}`,
        title: `${noise}${nfdTitle}`,
        who: `${noise}${nfdOwner}`,
        assigneeSeat: null,
        whoUserId: null,
      }),
      makeRow({
        id: ITEM_2,
        meetingId: MEETING_1,
        meetingTitle: nfdMeeting,
        title: noise,
        who: noise,
        assigneeSeat: null,
        whoUserId: null,
        assigned: false,
      }),
      makeRow({
        id: ITEM_3,
        meetingId: MEETING_2,
        meetingTitle: 'Họp khách hàng',
        title: 'Gọi xác nhận',
        who: '090\u3164123\u034F4567',
        assigneeSeat: null,
        whoUserId: null,
        assigned: false,
      }),
    ];

    const checklist = formatOpenActionsChecklistForShare({
      rows,
      groupBy: 'flat',
      locale: 'vi',
    });
    expect(checklist).not.toBeNull();
    expect(checklist).toBe(checklist?.normalize('NFC'));
    expect(checklist).toContain('Danh sách việc mở (2)');
    expect(checklist).toContain('- [ ] Gửi hợp đồng quý 4 (Nguyễn Thị Lan | Hạn: 18/12/2026 | Họp giao ban)');
    expect(checklist).toContain('- [ ] Gọi xác nhận (Chưa giao | Hạn: 18/12/2026 | Họp khách hàng)');
    expect(checklist).not.toContain('090');

    const ownerMeta = openActionOwnerMeta(
      { whoUserId: null, who: `${noise}${nfdOwner}`, assigneeSeat: null },
      'Chưa giao',
    );
    expect(ownerMeta.label).toBe('Nguyễn Thị Lan');
    expect(ownerMeta.label).toBe(ownerMeta.label.normalize('NFC'));
  });
});
