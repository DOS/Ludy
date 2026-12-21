// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for apps/app/src/lib/open-actions-filters.ts (#11085):
// prototype-safe task status lookup, Unicode/NFC/bidi/surrogate scrubbing, Gregorian calendar
// date validation, case-insensitive UUID grouping/lookups, blank header/citation guards, and
// safe relative URL and clipboard guards (100% deterministic with AI off).
import { describe, expect, it, vi } from 'vitest';
import {
  digestLines,
  factsKeyOf,
  type DigestAnswer,
  type DigestFacts,
  type OpenActionItemRow,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import {
  EMPTY_OPEN_ACTIONS_FILTERS,
  buildOpenActionsFilterUrl,
  copyPlainText,
  formatOpenActionsChecklistPlainText,
  formatWeeklyDigestPlainText,
  hasActiveOpenActionsFilter,
  parseOpenActionsFilterUrl,
  syncOpenActionsFilterUrl,
} from '../src/lib/open-actions-filters.ts';

const USER_LAN = '11111111-1111-4111-8111-11111111111a';
const USER_NAM = '22222222-2222-4222-8222-22222222222b';
const MEETING_1 = '00000000-0000-4000-8000-0000000000c1';
const ITEM_1 = '00000000-0000-4000-8000-000000000101';
const ITEM_2 = '00000000-0000-4000-8000-000000000102';

const MEMBERS = [
  { userId: USER_LAN, displayName: 'Chi\u0323 Lan', email: 'lan@example.com' },
  { userId: USER_NAM, displayName: 'Anh Nam', email: 'nam@example.com' },
] as const;

function makeRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-15T02:00:00.000Z',
    title: 'Gửi báo giá gói kế toán',
    who: 'Nam',
    whoUserId: USER_NAM,
    assigneeSeat: 'Trưởng nhóm Kinh doanh',
    when: '',
    whenDate: '2026-12-14',
    overdue: false,
    assigned: true,
    taskStatus: 'todo',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

function makeDigestFacts(over: Partial<DigestFacts> = {}): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp giao ban tuần',
        startedAt: '2026-12-15T02:00:00.000Z',
        decisions: ['Chốt chiết khấu 5%'],
        items: [
          {
            id: ITEM_1,
            title: 'Gửi báo giá',
            who: 'Nam',
            whoUserId: USER_NAM,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-12-18T00:00:00.000Z',
          },
        ],
      },
    ],
    cut: false,
    empty: false,
    ...over,
  };
}

describe('open-actions-filters hardening (#11085)', () => {
  it('uses prototype-safe task status lookup in Weekly Digest exports', () => {
    const prototypeKeys = ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty'];
    for (const key of prototypeKeys) {
      const facts = makeDigestFacts({
        meetings: [
          {
            meetingId: MEETING_1,
            title: 'Họp tuần',
            startedAt: '2026-12-15T02:00:00.000Z',
            decisions: [],
            items: [
              {
                id: ITEM_1,
                title: 'Kiểm tra tiến độ',
                who: 'Nam',
                whoUserId: USER_NAM,
                assigneeSeat: null,
                when: '',
                whenDate: null,
                assigned: true,
                taskStatus: key as unknown as SeriesOpenItem['taskStatus'],
                due: null,
              },
            ],
          },
        ],
      });
      const outVi = formatWeeklyDigestPlainText(facts, { locale: 'vi', members: MEMBERS });
      const outEn = formatWeeklyDigestPlainText(facts, { locale: 'en', members: MEMBERS });
      expect(outVi).toContain(`(Anh Nam | ${key})`);
      expect(outEn).toContain(`(Anh Nam | ${key})`);
      expect(outVi).not.toContain('function ');
      expect(outVi).not.toContain('[native code]');
      expect(outEn).not.toContain('function ');
      expect(outEn).not.toContain('[native code]');
    }

    // Blank or invisible-only taskStatus does not leave an empty pipe segment.
    const blankStatusFacts = makeDigestFacts({
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Họp tuần',
          startedAt: '2026-12-15T02:00:00.000Z',
          decisions: [],
          items: [
            {
              id: ITEM_1,
              title: 'Kiểm tra tiến độ',
              who: 'Nam',
              whoUserId: USER_NAM,
              assigneeSeat: null,
              when: '',
              whenDate: null,
              assigned: true,
              taskStatus: '  \u200B\u202E  ' as unknown as SeriesOpenItem['taskStatus'],
              due: null,
            },
          ],
        },
      ],
    });
    expect(formatWeeklyDigestPlainText(blankStatusFacts, { locale: 'vi', members: MEMBERS })).toContain(
      '- [1] Còn dở: Kiểm tra tiến độ (Anh Nam)',
    );
  });

  it('normalizes NFD to NFC, strips C0/C1/bidi/zero-width/lone surrogates, normalizes U+2028/U+2029, and caps search by code points', () => {
    const dirtyQuery =
      'ba\u200B\u0301o\u0000\u0007\u001F\u007F\u0080\u009F\u202A\u202E\u2066\u2069\u200E\u200F\u200B\u200C\u200D\uFEFF\u00AD\u2028gia\u0301\u2029📋';
    const parsed = parseOpenActionsFilterUrl(`?oaQ=${encodeURIComponent(dirtyQuery)}`);
    expect(parsed.filters.q).toBe('báo giá 📋');
    expect(parsed.filters.q).toBe(parsed.filters.q.normalize('NFC'));

    // Lone surrogates are stripped directly in sanitizeSearchParam (via buildOpenActionsFilterUrl / hasActiveOpenActionsFilter).
    const loneSurrogateUrl = buildOpenActionsFilterUrl(
      { pathname: '/acme/meetings' },
      {
        filters: {
          ...EMPTY_OPEN_ACTIONS_FILTERS,
          q: 'ba\u200B\u0301o\uD800\u2028gia\u0301\uDC00\uDC00\uD800📋',
        },
        groupBy: 'none',
      },
    );
    expect(parseOpenActionsFilterUrl(loneSurrogateUrl.slice(loneSurrogateUrl.indexOf('?'))).filters.q).toBe(
      'báo giá📋',
    );
    expect(hasActiveOpenActionsFilter({ ...EMPTY_OPEN_ACTIONS_FILTERS, q: '\uD800\uDC00'.split('').reverse().join('') })).toBe(
      false,
    );

    // Search query containing only invisible characters counts as inactive and is omitted from URL.
    const invisibleOnly = { ...EMPTY_OPEN_ACTIONS_FILTERS, q: ' \u200B\u202E\uFEFF\u0000\u009F\uD800 ' };
    expect(hasActiveOpenActionsFilter(invisibleOnly)).toBe(false);
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings' }, { filters: invisibleOnly, groupBy: 'none' })).toBe(
      '/acme/meetings',
    );

    // Astral emoji code points are capped at 200 code points without splitting surrogate pairs.
    const emojis = '😀'.repeat(205);
    const cappedEmoji = parseOpenActionsFilterUrl(`?oaQ=${encodeURIComponent(emojis)}`);
    expect(Array.from(cappedEmoji.filters.q)).toHaveLength(200);
    expect(cappedEmoji.filters.q).toBe('😀'.repeat(200));

    // NFD Vietnamese characters are normalized to NFC before the 200-code-point cap.
    const nfdVietnamese = 'a\u0301'.repeat(200);
    const cappedNfd = parseOpenActionsFilterUrl(`?oaQ=${encodeURIComponent(nfdVietnamese)}`);
    expect(cappedNfd.filters.q).toBe('á'.repeat(200));

    // cleanInline and cleanMultiline scrub bidi, controls, lone surrogates, NFD, and U+2028/U+2029.
    const dirtyRow = makeRow({
      meetingTitle: 'Ho\u0323p\u202E\u200B\u009F\uD800\u2028tuâ\u0300n\u2029\uDC00',
      title: 'Gư\u0309i\u200B\u00AD\u202E ba\u0301o\u0007\u0081 gia\u0301\u2028Do\u0300ng 2\u2029Do\u0300ng 3\uD800 📋',
      whoUserId: USER_LAN,
    });
    const out = formatOpenActionsChecklistPlainText([dirtyRow], {
      groupBy: 'meeting',
      locale: 'vi',
      members: MEMBERS,
    });
    expect(out).toBe(
      [
        'Họp tuần (15/12/2026)',
        '- [ ] Gửi báo giá',
        '  Dòng 2',
        '  Dòng 3 📋 (Hạn: 14/12/2026 | Chị Lan)',
      ].join('\n'),
    );
    expect(out).toBe(out.normalize('NFC'));
    expect(out.replace(/\n/g, '')).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u);
  });

  it('validates real Gregorian calendar dates (including leap years) and guards invalid timestamps', () => {
    const leapValid = makeRow({ whenDate: '2024-02-29', when: 'fallback', heldAt: '2024-02-29T02:00:00.000Z' });
    const centuryLeapValid = makeRow({ whenDate: '2000-02-29', when: 'fallback', heldAt: '2000-02-29T02:00:00.000Z' });
    const impossibleFeb31 = makeRow({ whenDate: '2026-02-31', when: 'thứ sáu', heldAt: '2026-02-31T02:00:00.000Z' });
    const nonLeap2026 = makeRow({ whenDate: '2026-02-29', when: '', heldAt: 'not-a-timestamp' });
    const centuryNonLeap1900 = makeRow({
      whenDate: '1900-02-29',
      when: '',
      heldAt: null as unknown as string,
    });
    const impossibleApr31 = makeRow({ whenDate: '2026-04-31', when: '', heldAt: 12345 as unknown as string });
    const twoDigitYear = makeRow({ whenDate: '0050-05-05', when: '', heldAt: '0050-05-05T02:00:00.000Z' });

    expect(
      formatOpenActionsChecklistPlainText([leapValid], { groupBy: 'meeting', locale: 'vi', members: MEMBERS }),
    ).toContain('Họp giao ban tuần (29/02/2024)\n- [ ] Gửi báo giá gói kế toán (Hạn: 29/02/2024 | Anh Nam)');

    expect(
      formatOpenActionsChecklistPlainText([leapValid], { groupBy: 'meeting', locale: 'en', members: MEMBERS }),
    ).toContain('Họp giao ban tuần (2024-02-29)\n- [ ] Gửi báo giá gói kế toán (Due: 2024-02-29 | Anh Nam)');

    expect(
      formatOpenActionsChecklistPlainText([centuryLeapValid], { groupBy: 'meeting', locale: 'vi', members: MEMBERS }),
    ).toContain('Họp giao ban tuần (29/02/2000)\n- [ ] Gửi báo giá gói kế toán (Hạn: 29/02/2000 | Anh Nam)');

    // Impossible date 2026-02-31 is rejected (never formatted as 31/02/2026 or rolled to March 3) and falls back to spoken when.
    const feb31OutVi = formatOpenActionsChecklistPlainText([impossibleFeb31], {
      groupBy: 'meeting',
      locale: 'vi',
      members: MEMBERS,
    });
    expect(feb31OutVi).toBe('Họp giao ban tuần\n- [ ] Gửi báo giá gói kế toán (Hạn: thứ sáu | Anh Nam)');
    expect(feb31OutVi).not.toContain('31/02/2026');
    expect(feb31OutVi).not.toContain('03/03/2026');

    // Non-leap 2026-02-29, 1900-02-29, 2026-04-31, year < 100, and non-string/invalid heldAt never throw or emit broken dates.
    for (const badRow of [nonLeap2026, centuryNonLeap1900, impossibleApr31, twoDigitYear]) {
      const viOut = formatOpenActionsChecklistPlainText([badRow], {
        groupBy: 'meeting',
        locale: 'vi',
        members: MEMBERS,
      });
      const enOut = formatOpenActionsChecklistPlainText([badRow], {
        groupBy: 'meeting',
        locale: 'en',
        members: MEMBERS,
      });
      expect(viOut).toBe('Họp giao ban tuần\n- [ ] Gửi báo giá gói kế toán (Anh Nam)');
      expect(enOut).toBe('Họp giao ban tuần\n- [ ] Gửi báo giá gói kế toán (Anh Nam)');
    }

    // Weekly Digest also rejects invalid item.due / item.whenDate / meeting.startedAt without throwing or emitting empty "Hạn: ".
    const badDigestFacts = makeDigestFacts({
      meetings: [
        {
          meetingId: MEETING_1,
          title: 'Họp tuần',
          startedAt: '2026-02-31T02:00:00.000Z',
          decisions: [],
          items: [
            {
              id: ITEM_1,
              title: 'Việc 1',
              who: 'Nam',
              whoUserId: USER_NAM,
              assigneeSeat: null,
              when: '',
              whenDate: '2026-02-31',
              assigned: true,
              taskStatus: 'todo',
              due: null,
            },
            {
              id: ITEM_2,
              title: 'Việc 2',
              who: 'Nam',
              whoUserId: USER_NAM,
              assigneeSeat: null,
              when: '',
              whenDate: null,
              assigned: true,
              taskStatus: 'todo',
              due: 'invalid-iso',
            },
          ],
        },
        {
          meetingId: '00000000-0000-4000-8000-0000000000c2',
          title: 'Họp khách hàng',
          startedAt: 'not-a-timestamp',
          decisions: ['Chốt lịch hẹn'],
          items: [],
        },
      ],
    });
    const badDigestOut = formatWeeklyDigestPlainText(badDigestFacts, { locale: 'vi', members: MEMBERS });
    expect(badDigestOut).toContain('1. Họp tuần\n- [1] Còn dở: Việc 1 (Anh Nam | Chưa làm)\n- [2] Còn dở: Việc 2 (Anh Nam | Chưa làm)');
    expect(badDigestOut).toContain('2. Họp khách hàng\n- [3] Đã chốt: Chốt lịch hẹn');
    expect(badDigestOut).not.toContain('Hạn:');

    // Non-ISO permissive Date.parse strings like '2026/02/31' or '12345' are also rejected by formatTimestampDay.
    const nonIsoHeldAt = makeRow({ heldAt: '2026/02/31', whenDate: null, when: '' });
    expect(
      formatOpenActionsChecklistPlainText([nonIsoHeldAt], { groupBy: 'meeting', locale: 'vi', members: MEMBERS }),
    ).toBe('Họp giao ban tuần\n- [ ] Gửi báo giá gói kế toán (Anh Nam)');
  });

  it('matches UUIDs case-insensitively, falls back blank meeting titles, and omits empty Vy bullets or broken citation suffixes', () => {
    const upperMeetingId = MEETING_1.toUpperCase();
    const upperUserId = USER_NAM.toUpperCase();

    const rows = [
      makeRow({
        id: ITEM_1,
        meetingId: upperMeetingId,
        meetingTitle: '  \u200B\u202E  ',
        whoUserId: upperUserId,
        title: 'Việc A',
        whenDate: null,
      }),
      makeRow({
        id: ITEM_2,
        meetingId: MEETING_1.toLowerCase(),
        meetingTitle: '',
        whoUserId: USER_NAM.toLowerCase(),
        title: 'Việc B',
        whenDate: null,
      }),
    ];

    // groupBy='meeting' merges uppercase & lowercase meetingId and falls back to localized untitled label.
    const byMeetingVi = formatOpenActionsChecklistPlainText(rows, {
      groupBy: 'meeting',
      locale: 'vi',
      members: MEMBERS,
    });
    expect(byMeetingVi).toBe(
      [
        'Cuộc họp (15/12/2026)',
        '- [ ] Việc A (Anh Nam)',
        '- [ ] Việc B (Anh Nam)',
      ].join('\n'),
    );

    const byMeetingEn = formatOpenActionsChecklistPlainText(rows, {
      groupBy: 'meeting',
      locale: 'en',
      members: MEMBERS,
    });
    expect(byMeetingEn).toBe(
      [
        'Untitled meeting (2026-12-15)',
        '- [ ] Việc A (Anh Nam)',
        '- [ ] Việc B (Anh Nam)',
      ].join('\n'),
    );

    // groupBy='owner' merges uppercase & lowercase whoUserId and resolves member displayName.
    const byOwnerVi = formatOpenActionsChecklistPlainText(rows, {
      groupBy: 'owner',
      locale: 'vi',
      members: MEMBERS,
    });
    expect(byOwnerVi).toBe(['Anh Nam', '- [ ] Việc A', '- [ ] Việc B'].join('\n'));
    expect(byOwnerVi.toLowerCase()).not.toContain(USER_NAM.toLowerCase());

    // When a matched member's displayName scrubs empty, fall back to their email cleanly.
    const emailFallbackMembers = [
      { userId: USER_NAM, displayName: ' \u200B\u202E ', email: 'nam@example.com' },
    ];
    expect(
      formatOpenActionsChecklistPlainText([rows[0]!], {
        groupBy: 'owner',
        locale: 'vi',
        members: emailFallbackMembers,
      }),
    ).toBe(['nam@example.com', '- [ ] Việc A'].join('\n'));

    // Weekly Digest: blank meeting title falls back cleanly, uppercase whoUserId resolves member,
    // empty Vy bullets are omitted, and empty/invalid facts omit "(Căn cứ: )" / "(Based on: )".
    const facts = makeDigestFacts({
      meetings: [
        {
          meetingId: upperMeetingId,
          title: ' \u200B\u0007 ',
          startedAt: '2026-12-15T02:00:00.000Z',
          decisions: ['Chốt giá mới'],
          items: [
            {
              id: ITEM_1,
              title: 'Gửi hợp đồng',
              who: 'Nam',
              whoUserId: upperUserId,
              assigneeSeat: null,
              when: '',
              whenDate: null,
              assigned: true,
              taskStatus: 'todo',
              due: null,
            },
          ],
        },
      ],
    });
    const lines = digestLines(facts);
    const key = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));

    const mixedVy: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [
        { text: '   \u200B\u202E   ', facts: [1] },
        { text: 'Đã chốt giá mới.', facts: [1, 1, 0, -2, 99, Number.NaN, 1.5] },
        { text: 'Cần theo sát hợp đồng.', facts: [] },
        { text: 'Câu không có chỉ số hợp lệ.', facts: [0, 99] },
      ],
      dropped: 0,
      lines: lines.length,
      factsKey: key,
    };

    const digestVi = formatWeeklyDigestPlainText(facts, {
      locale: 'vi',
      members: MEMBERS,
      vyAnswer: mixedVy,
      vyAnswerDays: 7,
    });
    expect(digestVi).toContain('1. Cuộc họp (15/12/2026)');
    expect(digestVi).toContain('- [2] Còn dở: Gửi hợp đồng (Anh Nam | Chưa làm)');
    expect(digestVi).toContain(
      [
        'Vy tóm tắt (bản nháp):',
        '- Đã chốt giá mới. (Căn cứ: 1)',
        '- Cần theo sát hợp đồng.',
        '- Câu không có chỉ số hợp lệ.',
      ].join('\n'),
    );
    expect(digestVi).not.toContain('(Căn cứ: )');
    expect(digestVi).not.toContain('-  (');

    const digestEn = formatWeeklyDigestPlainText(facts, {
      locale: 'en',
      members: MEMBERS,
      vyAnswer: mixedVy,
      vyAnswerDays: 7,
    });
    expect(digestEn).toContain('1. Untitled meeting (2026-12-15)');
    expect(digestEn).not.toContain('(Based on: )');

    // When all Vy sentences scrub empty, the entire Vy heading is omitted.
    const allEmptyVy: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: ' \u200B\u202E\u0000 ', facts: [1] }],
      dropped: 0,
      lines: lines.length,
      factsKey: key,
    };
    const digestWithoutVy = formatWeeklyDigestPlainText(facts, {
      locale: 'vi',
      members: MEMBERS,
      vyAnswer: allEmptyVy,
      vyAnswerDays: 7,
    });
    expect(digestWithoutVy).not.toContain('Vy tóm tắt');
  });

  it('enforces safe single-leading-slash relative pathnames and sanitized hashes in buildOpenActionsFilterUrl and syncOpenActionsFilterUrl', () => {
    const emptyState = { filters: EMPTY_OPEN_ACTIONS_FILTERS, groupBy: 'none' as const };
    const activeState = {
      filters: { ...EMPTY_OPEN_ACTIONS_FILTERS, ownerScope: 'mine' as const },
      groupBy: 'none' as const,
    };

    expect(buildOpenActionsFilterUrl({ pathname: '//evil.com/meetings', search: '', hash: '' }, activeState)).toBe(
      '/evil.com/meetings?oaOwner=mine',
    );
    expect(buildOpenActionsFilterUrl({ pathname: '///evil.com/meetings' }, emptyState)).toBe('/evil.com/meetings');
    expect(buildOpenActionsFilterUrl({ pathname: '/\\evil.com/meetings' }, emptyState)).toBe('/evil.com/meetings');
    expect(buildOpenActionsFilterUrl({ pathname: 'acme/meetings' }, emptyState)).toBe('/acme/meetings');
    expect(buildOpenActionsFilterUrl({ pathname: '' }, emptyState)).toBe('/');
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings?spoof=1#frag' }, activeState)).toBe(
      '/acme/meetings?oaOwner=mine',
    );

    // Hash normalization: enforces '#' prefix, strips controls/bidi/CRLF, omits empty '#'.
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings', hash: 'open' }, emptyState)).toBe(
      '/acme/meetings#open',
    );
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings', hash: '#open\u0000\u202E\r\n' }, emptyState)).toBe(
      '/acme/meetings#open',
    );
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings', hash: '#   ' }, emptyState)).toBe('/acme/meetings');
    expect(buildOpenActionsFilterUrl({ pathname: '/acme/meetings', hash: '#\u200B\uFEFF' }, emptyState)).toBe(
      '/acme/meetings',
    );

    // syncOpenActionsFilterUrl passes the safe single-leading-slash URL to history.replaceState.
    const calls: string[] = [];
    vi.stubGlobal('window', {
      location: { pathname: '//evil.com/meetings', search: '', hash: 'tab' },
      history: {
        state: null,
        replaceState: (_s: unknown, _t: string, url: string) => {
          calls.push(url);
        },
      },
    });
    try {
      syncOpenActionsFilterUrl(activeState);
      expect(calls).toEqual(['/evil.com/meetings?oaOwner=mine#tab']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects blank/invisible text and non-function clipboard.writeText in copyPlainText', async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyPlainText('', { writeText })).toBe(false);
    expect(await copyPlainText('   \n\t  ', { writeText })).toBe(false);
    expect(await copyPlainText('\u200B\u202E\uFEFF', { writeText })).toBe(false);
    expect(await copyPlainText(null as unknown as string, { writeText })).toBe(false);
    expect(writeText).not.toHaveBeenCalled();

    expect(
      await copyPlainText('hello', { writeText: 'not-a-fn' } as unknown as Pick<Clipboard, 'writeText'>),
    ).toBe(false);
    expect(await copyPlainText('hello', {} as unknown as Pick<Clipboard, 'writeText'>)).toBe(false);
    expect(await copyPlainText('hello', undefined)).toBe(false);

    expect(await copyPlainText('Nội dung hợp lệ', { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('Nội dung hợp lệ');
  });
});
