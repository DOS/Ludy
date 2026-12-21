// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { MeetingListItem, MeetingSummary } from '@ludy/kernel-contract';
import {
  EMPTY_MEETING_FILTER,
  buildMeetingsFilterUrl,
  buildMeetingsTabUrl,
  clearOrgScopedMeetingFilters,
  countActiveMeetingFilters,
  entityChoicesOf,
  filterAndSortMeetings,
  formatMeetingDuration,
  hasActiveMeetingFilter,
  hasLabel,
  labelChoicesOf,
  labelsByMeetingOf,
  meetingDateRangeBounds,
  parseMeetingsFilterUrl,
  parseMeetingsTab,
  sliceMeetingRowBadges,
  type MeetingListFilter,
  type MeetingSort,
  type MeetingsTab,
} from '../src/lib/meetings-list.ts';

function meeting(over: Partial<MeetingSummary> = {}): MeetingSummary {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Weekly sync',
    language: 'vi',
    visibility: 'attendees',
    status: 'ready',
    recorderUserId: '11111111-1111-4111-8111-111111111111',
    startedAt: '2026-11-20T02:00:00.000Z',
    endedAt: '2026-11-20T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2026-12-20',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: false,
    platform: null,
    readersCount: 2,
    createdAt: '2026-11-20T02:00:00.000Z',
    updatedAt: '2026-11-20T02:30:00.000Z',
    ...over,
  };
}

describe('meetings-list helpers (#4477)', () => {
  const sample: MeetingSummary[] = [
    meeting({
      id: '00000000-0000-4000-8000-000000000001',
      title: 'Họp báo giá khách A',
      status: 'completed',
      visibility: 'org',
      startedAt: '2026-11-20T02:00:00.000Z',
      lengthSeconds: 1800,
      hasAudio: true,
      hasVideo: false,
      hasTranscript: true,
      platform: 'meet',
    }),
    meeting({
      id: '00000000-0000-4000-8000-000000000002',
      title: 'Alpha design review',
      status: 'processing',
      visibility: 'attendees',
      startedAt: '2026-11-22T09:00:00.000Z',
      lengthSeconds: 5400,
      hasAudio: true,
      hasVideo: true,
      hasTranscript: false,
      platform: 'zoom',
    }),
    meeting({
      id: '00000000-0000-4000-8000-000000000003',
      title: 'Chốt hợp đồng đại lý',
      status: 'error',
      visibility: 'attendees',
      startedAt: null,
      createdAt: '2026-11-21T05:00:00.000Z',
      lengthSeconds: null,
      hasAudio: false,
      hasVideo: false,
      hasTranscript: false,
      platform: 'teams',
    }),
  ];

  it('filters by search (accented and unaccented), status, visibility, media, and platform', () => {
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, search: '  bao gia  ' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, status: 'processing' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, visibility: 'org' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, media: 'audio' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, media: 'video' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, media: 'transcript' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, platform: 'teams' }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000003',
    ]);
  });

  it('filters by a label of the meeting, whatever the case, and keeps every meeting with no label chosen (#4955)', () => {
    const labels = new Map<string, readonly string[]>([
      ['00000000-0000-4000-8000-000000000001', ['Khách Hoa Sen', 'Họp tuần']],
      ['00000000-0000-4000-8000-000000000003', ['khách hoa sen']],
    ]);
    const ids = (label: string) => filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, label }, 'started_desc', labels).map((m) => m.id);
    expect(ids('KHÁCH HOA SEN').sort()).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003']);
    expect(ids('Họp tuần')).toEqual(['00000000-0000-4000-8000-000000000001']);
    expect(ids('Không có')).toEqual([]);
    expect(ids('')).toHaveLength(sample.length);
    // With no labels read yet, a chosen label shows nothing rather than every meeting.
    expect(filterAndSortMeetings(sample, { ...EMPTY_MEETING_FILTER, label: 'Họp tuần' }, 'started_desc')).toEqual([]);
    expect(hasLabel(labels, '00000000-0000-4000-8000-000000000003', 'Khách Hoa Sen')).toBe(true);
    expect(hasLabel(labels, '00000000-0000-4000-8000-000000000002', 'Khách Hoa Sen')).toBe(false);
  });

  it('takes the labels and the label choices from the rows of the list, the same label whatever the case being one choice, the most used first (#4966)', () => {
    const rows: MeetingListItem[] = [
      { ...meeting({ id: '00000000-0000-4000-8000-000000000001' }), labels: ['Khách Hoa Sen', 'Họp tuần'] },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002' }), labels: ['khách hoa sen'] },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000003' }), labels: [] },
    ];
    expect(labelsByMeetingOf(rows).get('00000000-0000-4000-8000-000000000002')).toEqual(['khách hoa sen']);
    expect(labelsByMeetingOf(rows).get('00000000-0000-4000-8000-000000000003')).toEqual([]);
    expect(labelChoicesOf(rows)).toEqual([
      { label: 'Khách Hoa Sen', count: 2 },
      { label: 'Họp tuần', count: 1 },
    ]);
    expect(labelChoicesOf([])).toEqual([]);
    // The filter keeps the rows that carry the chosen label, and the rows keep their labels.
    const kept = filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, label: 'KHÁCH HOA SEN' }, 'started_desc', labelsByMeetingOf(rows));
    expect(kept.map((m) => m.id).sort()).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']);
    expect(kept.every((m) => Array.isArray(m.labels))).toBe(true);
  });

  it('extracts entityChoicesOf and filters meetings by linked party, deal, and project (#8773)', () => {
    const PARTY_A = '00000000-0000-4000-8000-0000000000a1';
    const PARTY_B = '00000000-0000-4000-8000-0000000000a2';
    const DEAL_1 = '00000000-0000-4000-8000-0000000000d1';
    const PROJ_1 = '00000000-0000-4000-8000-0000000000b1';
    const rows: MeetingListItem[] = [
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000001', title: 'Kickoff Hoa Sen' }),
        labels: [],
        links: [
          { kind: 'party', id: PARTY_A, name: 'Công ty Hoa Sen' },
          { kind: 'deal', id: DEAL_1, name: 'Gói ERP Q4' },
          { kind: 'project', id: PROJ_1, name: 'Triển khai ERP' },
        ],
        openActionCount: 2,
      },
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000002', title: 'Follow-up Hoa Sen' }),
        labels: [],
        links: [
          { kind: 'party', id: PARTY_A, name: 'Công ty Hoa Sen' },
          { kind: 'party', id: PARTY_B, name: 'Công ty Bình Minh' },
        ],
        openActionCount: 0,
      },
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000003', title: 'Internal sync' }),
        labels: [],
      },
    ];

    expect(entityChoicesOf(rows)).toEqual({
      parties: [
        { id: PARTY_A, name: 'Công ty Hoa Sen', count: 2 },
        { id: PARTY_B, name: 'Công ty Bình Minh', count: 1 },
      ],
      deals: [{ id: DEAL_1, name: 'Gói ERP Q4', count: 1 }],
      projects: [{ id: PROJ_1, name: 'Triển khai ERP', count: 1 }],
    });
    expect(entityChoicesOf([])).toEqual({ parties: [], deals: [], projects: [] });

    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, partyId: PARTY_A }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, dealId: DEAL_1 }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, projectId: PROJ_1 }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, partyId: PARTY_A, projectId: PROJ_1 }, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, partyId: PARTY_B, dealId: DEAL_1 }, 'started_desc')).toEqual([]);
  });

  // #8815: a row carries at most ten display links; the chosen entity may be the eleventh, which only the server's answer (it saw the stored links) knows.
  it('filters by the entity the server matched, not by the at most ten display links of a row', () => {
    const PARTY_A = '00000000-0000-4000-8000-0000000000a1';
    const filler = Array.from({ length: 10 }, (_, i) => ({ kind: 'project' as const, id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, name: `Dự án ${i}` }));
    const rows: MeetingListItem[] = [
      // The party is linked, but past the display links: the row does not show it.
      { ...meeting({ id: '00000000-0000-4000-8000-000000000001', title: 'Họp nhiều liên kết' }), labels: [], links: filler },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002', title: 'Họp có khách ngay đầu' }), labels: [], links: [{ kind: 'party', id: PARTY_A, name: 'Công ty Hoa Sen' }] },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000003', title: 'Họp khác' }), labels: [], links: [] },
    ];
    const filter = { ...EMPTY_MEETING_FILTER, partyId: PARTY_A };
    // The display links alone leave the first meeting out.
    expect(filterAndSortMeetings(rows, filter, 'started_desc').map((m) => m.id)).toEqual(['00000000-0000-4000-8000-000000000002']);
    // The server's answer (the stored links) has both.
    const matched = new Set(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']);
    expect(filterAndSortMeetings(rows, filter, 'started_desc', new Map(), matched).map((m) => m.id).sort()).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']);
    // With no entity filter the answer is not looked at, and the other filters still apply on top of it.
    expect(filterAndSortMeetings(rows, EMPTY_MEETING_FILTER, 'started_desc', new Map(), new Set()).map((m) => m.id)).toHaveLength(3);
    expect(filterAndSortMeetings(rows, { ...filter, search: 'đầu' }, 'started_desc', new Map(), matched).map((m) => m.id)).toEqual(['00000000-0000-4000-8000-000000000002']);
  });

  it('sorts across all 4 modes without mutating input', () => {
    const before = sample.map((m) => m.id);
    expect(filterAndSortMeetings(sample, EMPTY_MEETING_FILTER, 'started_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, EMPTY_MEETING_FILTER, 'started_asc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(filterAndSortMeetings(sample, EMPTY_MEETING_FILTER, 'title_asc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000001',
    ]);
    expect(filterAndSortMeetings(sample, EMPTY_MEETING_FILTER, 'duration_desc').map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
    ]);
    expect(sample.map((m) => m.id)).toEqual(before);
  });

  it('counts popover filters separately from search', () => {
    expect(countActiveMeetingFilters(EMPTY_MEETING_FILTER)).toBe(0);
    expect(hasActiveMeetingFilter(EMPTY_MEETING_FILTER)).toBe(false);
    expect(countActiveMeetingFilters({ ...EMPTY_MEETING_FILTER, search: 'hop' })).toBe(0);
    expect(hasActiveMeetingFilter({ ...EMPTY_MEETING_FILTER, search: 'hop' })).toBe(true);
    expect(
      countActiveMeetingFilters({
        ...EMPTY_MEETING_FILTER,
        search: 'hop',
        status: 'ready',
        visibility: 'org',
        media: 'transcript',
        platform: 'meet',
      }),
    ).toBe(4);
    expect(countActiveMeetingFilters({ ...EMPTY_MEETING_FILTER, label: 'Khách Hoa Sen' })).toBe(1);
    expect(countActiveMeetingFilters({ ...EMPTY_MEETING_FILTER, partyId: 'p1', dealId: 'd1', projectId: 'pr1' })).toBe(3);
    expect(hasActiveMeetingFilter({ ...EMPTY_MEETING_FILTER, projectId: 'pr1' })).toBe(true);
  });

  it('formats meeting duration across seconds, minutes, hours, and empty values', () => {
    const labels = {
      hours: (h: number) => `${h} h`,
      hoursMinutes: (h: number, m: number) => `${h} h ${m} min`,
      minutes: (m: number) => `${m} min`,
      seconds: (s: number) => `${s} sec`,
      empty: '-',
    };
    expect(formatMeetingDuration(null, labels)).toBe('-');
    expect(formatMeetingDuration(-5, labels)).toBe('-');
    expect(formatMeetingDuration(0, labels)).toBe('0 sec');
    expect(formatMeetingDuration(45, labels)).toBe('45 sec');
    expect(formatMeetingDuration(90, labels)).toBe('1 min');
    expect(formatMeetingDuration(3600, labels)).toBe('1 h');
    expect(formatMeetingDuration(5400, labels)).toBe('1 h 30 min');
  });
});

describe('meetings-list hardening (#10517)', () => {
  const NOW = new Date('2026-11-20T05:00:00.000Z');

  it('falls back to the real clock on an invalid now and returns null for an unknown range', () => {
    expect(() => meetingDateRangeBounds('7d', new Date(Number.NaN))).not.toThrow();
    expect(meetingDateRangeBounds('7d', new Date(Number.NaN))).not.toBeNull();
    expect(meetingDateRangeBounds('bogus' as never, NOW)).toBeNull();
    expect(meetingDateRangeBounds('7d', NOW)).toEqual({ from: '2026-11-14', to: '2026-11-20' });
    expect(() => filterAndSortMeetings([meeting()], { ...EMPTY_MEETING_FILTER, dateRange: '30d' }, 'started_desc', new Map(), undefined, { now: new Date('x') })).not.toThrow();
  });

  it('uses createdAt when startedAt is an invalid timestamp', () => {
    const bad = meeting({ id: '00000000-0000-4000-8000-000000000009', startedAt: 'invalid', createdAt: '2026-11-19T02:00:00.000Z' });
    const empty = meeting({ id: '00000000-0000-4000-8000-000000000008', startedAt: '', createdAt: '2026-11-18T02:00:00.000Z' });
    const ok = meeting({ id: '00000000-0000-4000-8000-000000000007', startedAt: '2026-11-20T02:00:00.000Z' });
    expect(filterAndSortMeetings([bad, ok, empty], { ...EMPTY_MEETING_FILTER, dateRange: '7d' }, 'started_desc', new Map(), undefined, { now: NOW }).map((m) => m.id)).toEqual([
      ok.id,
      bad.id,
      empty.id,
    ]);
  });

  it('strips C1 and bidi controls from the search and never splits a surrogate pair', () => {
    const parsed = parseMeetingsFilterUrl(`?q=${encodeURIComponent('a\u0085b\u202Ec\u2066d\u200Fe\u061Cf')}`);
    expect(parsed.filter.search).toBe('abcdef');
    const astral = '😀'.repeat(250);
    const cut = parseMeetingsFilterUrl(`?q=${encodeURIComponent(astral)}`).filter.search;
    expect(Array.from(cut)).toHaveLength(200);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut)).toBe(false);
    const url = buildMeetingsFilterUrl({ pathname: '/meetings' }, { filter: { ...EMPTY_MEETING_FILTER, search: 'x\uD800y\u202Ez' }, sort: 'started_desc' });
    expect(new URLSearchParams(url.split('?')[1]).get('q')).toBe('xyz');
  });

  it('writes only allowlisted filter and sort values to the URL', () => {
    const corrupted = {
      ...EMPTY_MEETING_FILTER,
      status: 'hacked',
      visibility: 'everyone',
      media: 'smell',
      platform: 'javascript:',
      dateRange: '999d',
    } as unknown as MeetingListFilter;
    expect(buildMeetingsFilterUrl({ pathname: '/meetings', search: '?keep=1' }, { filter: corrupted, sort: 'nope' as unknown as MeetingSort })).toBe('/meetings?keep=1');
    const good = buildMeetingsFilterUrl(
      { pathname: '/meetings' },
      { filter: { ...EMPTY_MEETING_FILTER, status: 'ready', media: 'video', dateRange: '30d' }, sort: 'title_asc' },
    );
    expect(parseMeetingsFilterUrl(good.slice(good.indexOf('?')))).toEqual({
      filter: { ...EMPTY_MEETING_FILTER, status: 'ready', media: 'video', dateRange: '30d' },
      sort: 'title_asc',
    });
  });

  it('falls back to a valid legacy tab and validates the tab and path it writes', () => {
    expect(parseMeetingsTab('?meetingsTab=invalid&tab=decisions')).toBe('decisions');
    expect(parseMeetingsTab('?meetingsTab=%20actions%20')).toBe('actions');
    expect(parseMeetingsTab('?meetingsTab=today&tab=decisions')).toBe('today');
    expect(parseMeetingsTab('?meetingsTab=x&tab=y')).toBe('recorded');
    expect(buildMeetingsTabUrl({ pathname: '/meetings', search: '?tab=x&a=1' }, 'bogus' as unknown as MeetingsTab)).toBe('/meetings?a=1');
    expect(buildMeetingsTabUrl({ pathname: '//evil.example/meetings' }, 'today')).toBe('/evil.example/meetings?meetingsTab=today');
  });

  it('matches mixed-case UUIDs for mine, entity filters and the server match set', () => {
    const USER = '11111111-1111-4111-8111-11111111aaaa';
    const PARTY = '00000000-0000-4000-8000-0000000000ab';
    const rows: MeetingListItem[] = [
      { ...meeting({ id: '00000000-0000-4000-8000-00000000000A', recorderUserId: USER.toUpperCase() }), labels: [], links: [{ kind: 'party', id: PARTY.toUpperCase(), name: 'Hoa Sen' }] },
      { ...meeting({ id: '00000000-0000-4000-8000-00000000000b', recorderUserId: '22222222-2222-4222-8222-222222222222' }), labels: [], links: [] },
    ];
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, mineOnly: true }, 'started_desc', new Map(), undefined, { currentUserId: USER }).map((m) => m.id)).toEqual([rows[0]!.id]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, partyId: PARTY }, 'started_desc').map((m) => m.id)).toEqual([rows[0]!.id]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, partyId: PARTY }, 'started_desc', new Map(), new Set([rows[0]!.id.toLowerCase()])).map((m) => m.id)).toEqual([rows[0]!.id]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, mineOnly: true }, 'started_desc', new Map(), undefined, { currentUserId: '' })).toEqual([]);
  });

  it('matches an NFD Vietnamese title against an NFC query', () => {
    const nfd = meeting({ title: 'Họp khách hàng'.normalize('NFD') });
    expect(filterAndSortMeetings([nfd], { ...EMPTY_MEETING_FILTER, search: 'khách hàng'.normalize('NFC') }, 'started_desc')).toHaveLength(1);
  });

  it('counts a label once per meeting whatever its case, and skips unknown or blank entity links', () => {
    const rows: MeetingListItem[] = [
      { ...meeting({ id: '00000000-0000-4000-8000-000000000001' }), labels: ['Khách', 'khách'], links: [] },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002' }), labels: ['KHÁCH'], links: [] },
    ];
    expect(labelChoicesOf(rows)).toEqual([{ label: 'Khách', count: 2 }]);
    expect(hasLabel(labelsByMeetingOf(rows), rows[0]!.id, '   ')).toBe(false);

    const PARTY = '00000000-0000-4000-8000-0000000000a1';
    const linked: MeetingListItem[] = [
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000001' }),
        labels: [],
        links: [
          { kind: 'party', id: PARTY, name: 'Hoa Sen' },
          { kind: 'party', id: PARTY.toUpperCase(), name: 'Hoa Sen' },
          { kind: 'vendor', id: '00000000-0000-4000-8000-0000000000c1', name: 'Lạ' } as never,
          { kind: 'deal', id: '  ', name: 'Trống' },
          { kind: 'project', id: '00000000-0000-4000-8000-0000000000b1', name: '   ' },
        ],
      },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002' }), labels: [], links: [{ kind: 'party', id: PARTY.toUpperCase(), name: 'Hoa Sen' }] },
    ];
    expect(entityChoicesOf(linked)).toEqual({ parties: [{ id: PARTY, name: 'Hoa Sen', count: 2 }], deals: [], projects: [] });
  });

  it('freezes the default filter', () => {
    expect(Object.isFrozen(EMPTY_MEETING_FILTER)).toBe(true);
  });

  it('rejects a NaN open-action count and sorts non-finite lengths last', () => {
    const rows = [
      { ...meeting({ id: '00000000-0000-4000-8000-000000000001', lengthSeconds: Number.NaN }), openActionCount: Number.NaN },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002', lengthSeconds: 60 }), openActionCount: 1 },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000003', lengthSeconds: Number.NEGATIVE_INFINITY }), openActionCount: 0 },
    ];
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, hasOpenActions: true }, 'started_desc').map((m) => m.id)).toEqual([rows[1]!.id]);
    expect(filterAndSortMeetings(rows, EMPTY_MEETING_FILTER, 'duration_desc').map((m) => m.id)).toEqual([rows[1]!.id, rows[0]!.id, rows[2]!.id]);
  });

  it('never yields a NaN badge overflow and formats an undefined duration as empty', () => {
    expect(sliceMeetingRowBadges([1, 2, 3, 4], Number.NaN)).toEqual({ visible: [1, 2], overflow: [3, 4], overflowCount: 2 });
    expect(sliceMeetingRowBadges([1, 2, 3], Number.POSITIVE_INFINITY)).toEqual({ visible: [1, 2, 3], overflow: [], overflowCount: 0 });
    expect(sliceMeetingRowBadges([1, 2], Number.NEGATIVE_INFINITY)).toEqual({ visible: [], overflow: [1, 2], overflowCount: 2 });
    const labels = { hours: () => 'h', hoursMinutes: () => 'hm', minutes: () => 'm', seconds: () => 's', empty: '-' };
    expect(formatMeetingDuration(undefined, labels)).toBe('-');
    expect(formatMeetingDuration(Number.NaN, labels)).toBe('-');
  });
});

describe('meetings-list hardening (#11152)', () => {
  it('clears org-scoped label along with entity IDs and preserves reference identity when all four are empty', () => {
    const clean: MeetingListFilter = {
      ...EMPTY_MEETING_FILTER,
      search: 'hoa sen',
      status: 'ready',
      mineOnly: true,
      dateRange: '7d',
    };
    expect(clearOrgScopedMeetingFilters(clean)).toBe(clean);

    const withLabelOnly: MeetingListFilter = {
      ...clean,
      label: 'Khách Hoa Sen',
    };
    const clearedLabel = clearOrgScopedMeetingFilters(withLabelOnly);
    expect(clearedLabel).not.toBe(withLabelOnly);
    expect(clearedLabel).toEqual({ ...clean, label: '', partyId: '', dealId: '', projectId: '' });

    const withAll: MeetingListFilter = {
      ...clean,
      label: 'Khách Hoa Sen',
      partyId: '00000000-0000-4000-8000-0000000000a1',
      dealId: '00000000-0000-4000-8000-0000000000d1',
      projectId: '00000000-0000-4000-8000-0000000000b1',
    };
    expect(clearOrgScopedMeetingFilters(withAll)).toEqual(clean);
  });

  it('normalizes protocol-relative pathnames and strips control characters in buildMeetingsFilterUrl and buildMeetingsTabUrl', () => {
    const state = { filter: { ...EMPTY_MEETING_FILTER, mineOnly: true }, sort: 'started_desc' as const };
    expect(buildMeetingsFilterUrl({ pathname: '//evil.test/meetings' }, state)).toBe('/evil.test/meetings?mine=1');
    expect(buildMeetingsFilterUrl({ pathname: '/\\evil.test/meetings' }, state)).toBe('/evil.test/meetings?mine=1');
    expect(buildMeetingsFilterUrl({ pathname: '///evil.test/meetings' }, state)).toBe('/evil.test/meetings?mine=1');
    expect(buildMeetingsFilterUrl({ pathname: '\t//evil.test/meetings\r\n', hash: '#list\u0000\u202E' }, state)).toBe(
      '/evil.test/meetings?mine=1#list',
    );
    expect(buildMeetingsFilterUrl({ pathname: '/\u0000/evil.test/meetings' }, state)).toBe('/evil.test/meetings?mine=1');
    expect(buildMeetingsTabUrl({ pathname: '\t/\\evil.test/meetings\r\n', hash: '#top\u202E' }, 'today')).toBe(
      '/evil.test/meetings?meetingsTab=today#top',
    );
  });

  it('ignores whitespace-only and invisible-only filter values in filterAndSortMeetings, countActiveMeetingFilters, and hasActiveMeetingFilter', () => {
    const rows: MeetingListItem[] = [
      { ...meeting({ id: '00000000-0000-4000-8000-000000000001', title: 'Họp tuần' }), labels: ['Khách Hoa Sen'], links: [] },
      { ...meeting({ id: '00000000-0000-4000-8000-000000000002', title: 'Review Q4' }), labels: [], links: [] },
    ];
    const labels = labelsByMeetingOf(rows);

    const blankFilter: MeetingListFilter = {
      ...EMPTY_MEETING_FILTER,
      search: '  \u200B\u202E\u0000  ',
      label: '  \u200B\u200E\t  ',
      partyId: '   ',
      dealId: '\u200B\u202E',
      projectId: '\u0000\t\n',
    };

    expect(countActiveMeetingFilters(blankFilter)).toBe(0);
    expect(hasActiveMeetingFilter(blankFilter)).toBe(false);
    expect(filterAndSortMeetings(rows, blankFilter, 'started_desc', labels, new Set()).map((m) => m.id)).toEqual([
      rows[0]!.id,
      rows[1]!.id,
    ]);
  });

  it('keys labelsByMeetingOf by normalized meeting id, sanitizes/merges duplicates safely, and matches mixed-case UUIDs in .get() and hasLabel', () => {
    const MIXED_ID = '00000000-0000-4000-8000-0000000000Ab';
    const rows: MeetingListItem[] = [
      { ...meeting({ id: `  ${MIXED_ID}  ` }), labels: ['  Khách\u202E   Hoa Sen  ', '\u200B  '] },
      { ...meeting({ id: MIXED_ID.toLowerCase() }), labels: ['khách hoa sen', 'Họp\u202E tuần'] },
      { ...meeting({ id: MIXED_ID.toUpperCase() }), labels: [] },
    ];
    const map = labelsByMeetingOf(rows);
    expect(map.size).toBe(1);
    expect([...map.keys()]).toEqual([MIXED_ID.toLowerCase()]);
    expect(map.get(MIXED_ID.toLowerCase())).toEqual(['Khách Hoa Sen', 'Họp tuần']);
    expect(map.get(MIXED_ID.toUpperCase())).toEqual(['Khách Hoa Sen', 'Họp tuần']);
    expect(map.get(`  ${MIXED_ID}  `)).toEqual(['Khách Hoa Sen', 'Họp tuần']);
    expect(map.has(MIXED_ID.toUpperCase())).toBe(true);
    expect(map.get('   ')).toBeUndefined();
    expect(map.has('   ')).toBe(false);
    expect(hasLabel(map, MIXED_ID.toLowerCase(), 'Khách Hoa Sen')).toBe(true);
    expect(hasLabel(map, MIXED_ID.toUpperCase(), 'họp tuần')).toBe(true);
    expect(hasLabel(map, `  ${MIXED_ID}  `, 'Họp tuần')).toBe(true);
    expect(
      filterAndSortMeetings([meeting({ id: MIXED_ID.toUpperCase() })], { ...EMPTY_MEETING_FILTER, label: 'Họp tuần' }, 'started_desc', map).map(
        (m) => m.id,
      ),
    ).toEqual([MIXED_ID.toUpperCase()]);
  });

  it('validates UUIDs and sanitizes choice names in entityChoicesOf and stores cleaned labels in labelChoicesOf', () => {
    const VALID_PARTY = '00000000-0000-4000-8000-0000000000A1';
    const VALID_DEAL = '00000000-0000-4000-8000-0000000000D1';
    const VALID_PROJECT = '00000000-0000-4000-8000-0000000000B1';
    const rows: MeetingListItem[] = [
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000001' }),
        labels: ['  Khách   Hoa\tSen  ', '\u200B\u202E', 'Họp\u202E\ntuần'],
        links: [
          { kind: 'party', id: ` ${VALID_PARTY} `, name: '  Công ty\u202E\u0000\uD800 Hoa\t\nSen  ' },
          { kind: 'party', id: 'not-a-uuid', name: 'Invalid ID Party' },
          { kind: 'deal', id: `${VALID_DEAL}\u200B`, name: 'Invisible Suffixed UUID' },
          { kind: 'deal', id: VALID_DEAL, name: '\u200B\u202E\u0000\uD800   ' },
          { kind: 'project', id: VALID_PROJECT, name: 'Dự\u0007 án\u2066 ERP' },
        ],
      },
      {
        ...meeting({ id: '00000000-0000-4000-8000-000000000002' }),
        labels: ['khách hoa sen'.normalize('NFD')],
        links: [{ kind: 'party', id: VALID_PARTY.toLowerCase(), name: 'Công ty Hoa Sen' }],
      },
    ];

    expect(entityChoicesOf(rows)).toEqual({
      parties: [{ id: VALID_PARTY.toLowerCase(), name: 'Công ty Hoa Sen', count: 2 }],
      deals: [],
      projects: [{ id: VALID_PROJECT.toLowerCase(), name: 'Dự án ERP', count: 1 }],
    });
    expect(labelChoicesOf(rows)).toEqual([
      { label: 'Khách Hoa Sen', count: 2 },
      { label: 'Họp tuần', count: 1 },
    ]);
  });

  it('sanitizes filter.search controls inside filterAndSortMeetings and uses locale-neutral lowercasing', () => {
    const rows = [
      meeting({ id: '00000000-0000-4000-8000-000000000001', title: 'INTERNAL Báo giá Hoa Sen' }),
      meeting({ id: '00000000-0000-4000-8000-000000000002', title: 'Khác' }),
    ];
    expect(
      filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, search: '  báo\u202E\u0000 giá\uD800  ' }, 'started_desc').map((m) => m.id),
    ).toEqual([rows[0]!.id]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, search: 'báo\r\ngiá' }, 'started_desc').map((m) => m.id)).toEqual([rows[0]!.id]);
    expect(filterAndSortMeetings(rows, { ...EMPTY_MEETING_FILTER, search: 'internal' }, 'started_desc').map((m) => m.id)).toEqual([rows[0]!.id]);
  });

  it('computes monthEndIsoDay accurately for years 0-99 without Date.UTC mapping them to 1900-1999', () => {
    // Year 0004 is a leap year; Date.UTC(4, 2, 0) would have produced 1904-02-29.
    expect(meetingDateRangeBounds('this_month', new Date('0004-02-15T05:00:00.000Z'))).toEqual({
      from: '0004-02-01',
      to: '0004-02-29',
    });
    // Year 0000 is a leap year (divisible by 400); Date.UTC(0, 2, 0) mapped to 1900 (non-leap) -> 1900-02-28.
    expect(meetingDateRangeBounds('this_month', new Date('0000-02-15T05:00:00.000Z'))).toEqual({
      from: '0000-02-01',
      to: '0000-02-29',
    });
    // Year 0050 is a non-leap year; Date.UTC(50, 2, 0) would have produced 1950-02-28.
    expect(meetingDateRangeBounds('this_month', new Date('0050-02-15T05:00:00.000Z'))).toEqual({
      from: '0050-02-01',
      to: '0050-02-28',
    });
  });
});
