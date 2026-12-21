// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11338: OAuth scope hygiene, consistent prep counts and copy formatting,
// prototype/getter-safe response parsers, and defensive countdown/URL/line formatting in agenda.ts.
import { describe, expect, it } from 'vitest';
import {
  AGENDA_SCOPE,
  agendaLine,
  agendaPrepUrl,
  formatAgendaCountdown,
  formatAgendaPrepCounts,
  formatAgendaPrepForCopy,
  formatPrepShortDate,
  formatRecordingOptionsSummary,
  isPrepActionOverdue,
  readAgendaNext,
  readAgendaPrep,
  serviceOfHost,
  signInScopes,
  type AgendaCountdownLabels,
  type AgendaEvent,
  type AgendaPrepCopyLabels,
  type AgendaPrepCountLabels,
  type AgendaPrepItem,
  type RecordingOptionsSummaryInput,
} from '../src/agenda.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const VALID_EVENT: AgendaEvent = {
  id: AGENDA_ID,
  title: 'Họp giao ban',
  startsAt: '2026-12-17T10:00:00.000Z',
  endsAt: '2026-12-17T10:30:00.000Z',
  joinHost: 'meet.google.com',
};
const VALID_PREP: AgendaPrepItem = {
  agendaId: AGENDA_ID,
  previousMeetingId: PREV_MEETING_ID,
  previousMeetingTitle: 'Họp giao ban tuần trước',
  previousMeetingDate: '2026-12-10T03:00:00.000Z',
  decisions: ['Chốt ngân sách quý 4'],
  openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-15' }],
};
const VI_COUNT_LABELS: AgendaPrepCountLabels = {
  actionOne: VIETNAMESE.agendaPrepCountActionOne,
  actionMany: VIETNAMESE.agendaPrepCountActionMany,
  decisionOne: VIETNAMESE.agendaPrepCountDecisionOne,
  decisionMany: VIETNAMESE.agendaPrepCountDecisionMany,
};
const VI_COPY_LABELS: AgendaPrepCopyLabels = {
  title: VIETNAMESE.agendaPrepTitle,
  from: VIETNAMESE.agendaPrepFrom,
  actionsHeading: VIETNAMESE.agendaPrepActions,
  decisionsHeading: VIETNAMESE.agendaPrepDecisions,
  due: VIETNAMESE.agendaPrepDue,
  overdue: VIETNAMESE.agendaPrepOverdue,
};

describe('signInScopes hardening (#11338)', () => {
  it('rejects ASCII/Unicode whitespace, control, and invisible scope injection tokens', () => {
    const tagChar = String.fromCodePoint(0xe0001);
    const badTokens = [
      'meetings admin',
      'meetings\tadmin',
      'meetings\nadmin',
      'meetings\r\nadmin',
      'meetings\u00A0admin',
      'meetings\u2000admin',
      'meetings\u3000admin',
      'meetings\u2028admin',
      'meetings\u2029admin',
      '\tmeetings',
      'meetings\n',
      '\uFEFFmeetings',
      'meetings\u200B',
      'meetings\u200Badmin',
      'meetings\u0000',
      'meetings\u0007',
      'meetings\u007F',
      'meetings\u0085',
      'meetings\u009F',
      'meetings\u202E',
      'meetings\u2060',
      'meetings\u2800',
      'meetings\u3164',
      'meetings\uFFA0',
      'meetings\uD800',
      `meetings${tagChar}`,
    ];
    expect(signInScopes(badTokens, false)).toEqual([]);
    expect(signInScopes([...badTokens, '  meetings  ', 'notes:read'], true)).toEqual([
      'meetings',
      'notes:read',
      AGENDA_SCOPE,
    ]);
  });

  it('guards non-array featureScopes, non-string entries, sparse holes, and throwing getters', () => {
    expect(signInScopes(null as unknown as readonly string[], false)).toEqual([]);
    expect(signInScopes(null as unknown as readonly string[], true)).toEqual([AGENDA_SCOPE]);
    expect(signInScopes(undefined as unknown as readonly string[], true)).toEqual([AGENDA_SCOPE]);
    expect(signInScopes('meetings' as unknown as readonly string[], false)).toEqual([]);
    expect(signInScopes({ 0: 'meetings', length: 1 } as unknown as readonly string[], false)).toEqual([]);
    expect(
      signInScopes([null, undefined, 123, {}, ['meetings'], 'notes'] as unknown as readonly string[], false),
    ).toEqual(['notes']);
    expect(signInScopes(['meetings'], 'true' as unknown as boolean)).toEqual(['meetings']);

    const sparse: string[] = [];
    sparse.length = 3;
    sparse[1] = 'meetings';
    expect(signInScopes(sparse, true)).toEqual(['meetings', AGENDA_SCOPE]);

    const throwingArray: string[] = ['meetings', 'notes'];
    Object.defineProperty(throwingArray, 0, {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(signInScopes(throwingArray, true)).toEqual(['notes', AGENDA_SCOPE]);
  });
});

describe('formatAgendaPrepCounts and formatAgendaPrepForCopy hardening (#11338)', () => {
  it('filters blank/invisible items before capping so badge counts always match copied output', () => {
    const mixedItem: AgendaPrepItem = {
      ...VALID_PREP,
      openActions: [
        { title: '   ', dueDate: '2026-12-15' },
        { title: '\u200B\u202E\u0007\uD800', dueDate: '2026-12-15' },
        { title: 'Việc 1', dueDate: '2026-12-15' },
        { title: 'Việc 2', dueDate: '2026-12-16' },
        { title: 'Việc 3', dueDate: '2026-12-17' },
        { title: 'Việc 4 (vượt giới hạn)', dueDate: '2026-12-18' },
      ],
      decisions: [
        '',
        ' \uFEFF\u2800\u3164 ',
        'Quyết định 1',
        'Quyết định 2',
        'Quyết định 3',
        'Quyết định 4 (vượt giới hạn)',
      ],
    };

    expect(formatAgendaPrepCounts(mixedItem, VI_COUNT_LABELS)).toBe('3 việc · 3 quyết định');
    const copied = formatAgendaPrepForCopy(mixedItem, VI_COPY_LABELS, { todayIso: '2026-12-18' });
    expect(copied).toContain('- Việc 1');
    expect(copied).toContain('- Việc 2');
    expect(copied).toContain('- Việc 3');
    expect(copied).not.toContain('Việc 4');
    expect(copied).toContain('- Quyết định 1');
    expect(copied).toContain('- Quyết định 2');
    expect(copied).toContain('- Quyết định 3');
    expect(copied).not.toContain('Quyết định 4');

    const allBlankItem: AgendaPrepItem = {
      ...VALID_PREP,
      openActions: [
        { title: '   ', dueDate: '2026-12-15' },
        { title: '\u200B\u202E\u0007', dueDate: null },
      ],
      decisions: ['', '\uFEFF\u2800'],
    };
    expect(formatAgendaPrepCounts(allBlankItem, VI_COUNT_LABELS)).toBe('');
    expect(formatAgendaPrepForCopy(allBlankItem, VI_COPY_LABELS, { todayIso: '2026-12-18' })).toBe('');

    const oneVisibleItem: AgendaPrepItem = {
      ...VALID_PREP,
      openActions: [
        { title: ' ', dueDate: null },
        { title: '\u200B', dueDate: null },
        { title: 'Việc duy nhất', dueDate: null },
      ],
      decisions: [],
    };
    expect(formatAgendaPrepCounts(oneVisibleItem, VI_COUNT_LABELS)).toBe('1 việc');
    expect(formatAgendaPrepForCopy(oneVisibleItem, VI_COPY_LABELS, { todayIso: '2026-12-18' })).toContain(
      '- Việc duy nhất',
    );
  });

  it('caps titles and items to 140 code points, omits malformed due dates, and falls back when todayIso is invalid', () => {
    const longPrevTitle = `${'ệ'.normalize('NFD').repeat(145)}tail`;
    const longActionTitle = `${'🔥'.repeat(145)}x`;
    const longDecision = `${'a'.repeat(150)}`;

    const copied = formatAgendaPrepForCopy(
      {
        ...VALID_PREP,
        previousMeetingTitle: longPrevTitle,
        previousMeetingDate: '2026-02-30',
        openActions: [
          { title: longActionTitle, dueDate: '2026-02-30' },
          { title: 'Quá hạn thật', dueDate: '2000-01-01' },
          { title: 'Tương lai xa', dueDate: '2099-12-31' },
        ],
        decisions: [longDecision],
      },
      VI_COPY_LABELS,
      { todayIso: '2026-02-30' },
    );

    expect(copied.isWellFormed()).toBe(true);
    expect(copied).toContain(`Từ: ${'ệ'.repeat(140)}`);
    expect(copied).not.toContain('2026-02-30');
    expect(copied).toContain(`- ${'🔥'.repeat(140)}\n`);
    expect(copied).toContain('- Quá hạn thật (Hạn 01/01, Quá hạn)');
    expect(copied).toContain('- Tương lai xa (Hạn 31/12)');
    expect(copied).not.toContain('Tương lai xa (Hạn 31/12, Quá hạn)');
    expect(copied).toContain(`- ${'a'.repeat(140)}`);
    expect(copied).not.toContain('a'.repeat(141));

    const badDueVariants = formatAgendaPrepForCopy(
      {
        ...VALID_PREP,
        openActions: [
          { title: 'Clock 24h', dueDate: '2026-05-01T24:00:00Z' },
          { title: 'Garbage', dueDate: 'not-a-date' },
          { title: 'Year 10000 VN', dueDate: '9999-12-31T17:00:00Z' },
        ],
        decisions: [],
      },
      VI_COPY_LABELS,
      { todayIso: 'not-a-date' },
    );
    expect(badDueVariants).toContain('- Clock 24h\n- Garbage\n- Year 10000 VN');
    expect(badDueVariants).not.toContain('24:00');
    expect(badDueVariants).not.toContain('not-a-date');
    expect(badDueVariants).not.toContain('9999-12-31');
  });

  it('survives null, non-object, non-array, non-string, and throwing-getter inputs without throwing', () => {
    expect(formatAgendaPrepCounts(null as unknown as AgendaPrepItem, VI_COUNT_LABELS)).toBe('');
    expect(formatAgendaPrepCounts(VALID_PREP, null as unknown as AgendaPrepCountLabels)).toBe('');
    expect(
      formatAgendaPrepCounts(
        { openActions: 'not-array', decisions: 42 } as unknown as AgendaPrepItem,
        VI_COUNT_LABELS,
      ),
    ).toBe('');
    expect(
      formatAgendaPrepCounts(
        {
          openActions: [null, 123, { title: 456 }, { title: 'Hợp lệ', dueDate: 999 }],
          decisions: [null, 123, 'Quyết định'],
        } as unknown as AgendaPrepItem,
        {
          actionOne: '1\r\n việc\u202E\u0007',
          actionMany: 123,
          decisionOne: '1\t quyết định\u200B',
          decisionMany: null,
        } as unknown as AgendaPrepCountLabels,
      ),
    ).toBe('1 việc · 1 quyết định');

    expect(formatAgendaPrepForCopy(null as unknown as AgendaPrepItem, VI_COPY_LABELS)).toBe('');
    expect(formatAgendaPrepForCopy(VALID_PREP, null as unknown as AgendaPrepCopyLabels)).toBe('');
    expect(
      formatAgendaPrepForCopy(
        {
          agendaId: AGENDA_ID,
          previousMeetingId: PREV_MEETING_ID,
          previousMeetingTitle: 123,
          previousMeetingDate: null,
          openActions: [null, 'bad', { title: 42 }, { title: 'Việc hợp lệ', dueDate: 123 }],
          decisions: [null, {}, 'Quyết định hợp lệ'],
        } as unknown as AgendaPrepItem,
        {
          title: 123,
          from: null,
          actionsHeading: 'Việc',
          decisionsHeading: undefined,
          due: null,
          overdue: 999,
        } as unknown as AgendaPrepCopyLabels,
        'bad-options' as unknown as { readonly todayIso?: string },
      ),
    ).toBe('Việc:\n- Việc hợp lệ\n\n- Quyết định hợp lệ');

    const throwingItem = Object.defineProperty({}, 'openActions', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    }) as unknown as AgendaPrepItem;
    expect(formatAgendaPrepCounts(throwingItem, VI_COUNT_LABELS)).toBe('');
    expect(formatAgendaPrepForCopy(throwingItem, VI_COPY_LABELS)).toBe('');
  });
});

describe('readAgendaNext and readAgendaPrep prototype and getter safety (#11338)', () => {
  it('ignores inherited json and payload properties while accepting null-prototype objects', () => {
    const inheritedNext = Object.create({ json: { enabled: true, events: [VALID_EVENT] } });
    expect(readAgendaNext(inheritedNext)).toBeNull();

    const ownWithInheritedJsonNext = Object.assign(
      Object.create({ json: { enabled: true, events: [VALID_EVENT] } }),
      { enabled: false, events: [] },
    );
    expect(readAgendaNext(ownWithInheritedJsonNext)).toEqual({ enabled: false, events: [] });

    const inheritedFieldsNext = Object.create({ enabled: true, events: [VALID_EVENT] });
    expect(readAgendaNext(inheritedFieldsNext)).toBeNull();

    const nullProtoNext = Object.assign(Object.create(null), { enabled: true, events: [VALID_EVENT] });
    expect(readAgendaNext(nullProtoNext)).toEqual({ enabled: true, events: [VALID_EVENT] });

    const inheritedPrep = Object.create({ json: { enabled: true, items: [VALID_PREP] } });
    expect(readAgendaPrep(inheritedPrep)).toBeNull();

    const ownWithInheritedJsonPrep = Object.assign(
      Object.create({ json: { enabled: true, items: [VALID_PREP] } }),
      { enabled: false, items: [] },
    );
    expect(readAgendaPrep(ownWithInheritedJsonPrep)).toEqual({ enabled: false, items: [] });

    const inheritedFieldsPrep = Object.create({ enabled: true, items: [VALID_PREP] });
    expect(readAgendaPrep(inheritedFieldsPrep)).toBeNull();

    const nullProtoPrep = Object.assign(Object.create(null), { enabled: true, items: [VALID_PREP] });
    expect(readAgendaPrep(nullProtoPrep)).toEqual({ enabled: true, items: [VALID_PREP] });
  });

  it('fails closed to null on throwing getters, sparse arrays, and prevents getter TOCTOU', () => {
    const throwingJson = Object.defineProperty({}, 'json', {
      enumerable: true,
      get() {
        throw new Error('json getter boom');
      },
    });
    expect(readAgendaNext(throwingJson)).toBeNull();
    expect(readAgendaPrep(throwingJson)).toBeNull();

    const throwingEvent = { ...VALID_EVENT };
    Object.defineProperty(throwingEvent, 'title', {
      enumerable: true,
      get() {
        throw new Error('title getter boom');
      },
    });
    expect(readAgendaNext({ json: { enabled: true, events: [throwingEvent] } })).toBeNull();

    const throwingPrepRow = { ...VALID_PREP };
    Object.defineProperty(throwingPrepRow, 'previousMeetingTitle', {
      enumerable: true,
      get() {
        throw new Error('prep title boom');
      },
    });
    expect(readAgendaPrep({ json: { enabled: true, items: [throwingPrepRow] } })).toBeNull();

    const throwingAction = { title: 'A', dueDate: null };
    Object.defineProperty(throwingAction, 'dueDate', {
      enumerable: true,
      get() {
        throw new Error('dueDate boom');
      },
    });
    expect(
      readAgendaPrep({ json: { enabled: true, items: [{ ...VALID_PREP, openActions: [throwingAction] }] } }),
    ).toBeNull();

    const sparseEvents: AgendaEvent[] = [];
    sparseEvents.length = 1;
    expect(readAgendaNext({ enabled: true, events: sparseEvents })).toBeNull();

    const sparseDecisions: string[] = [];
    sparseDecisions.length = 1;
    expect(
      readAgendaPrep({ enabled: true, items: [{ ...VALID_PREP, decisions: sparseDecisions }] }),
    ).toBeNull();

    // Single read per field prevents TOCTOU where a getter flips after validation.
    let agendaIdReads = 0;
    const toctouRow = { ...VALID_PREP };
    Object.defineProperty(toctouRow, 'agendaId', {
      enumerable: true,
      get() {
        agendaIdReads += 1;
        return agendaIdReads === 1 ? AGENDA_ID : 'not-a-uuid';
      },
    });
    const parsedPrep = readAgendaPrep({ enabled: true, items: [toctouRow] });
    expect(agendaIdReads).toBe(1);
    expect(parsedPrep?.items[0]?.agendaId).toBe(AGENDA_ID);

    const throwingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('proxy trap boom');
        },
      },
    );
    expect(readAgendaNext(throwingProxy)).toBeNull();
    expect(readAgendaPrep(throwingProxy)).toBeNull();
  });
});

describe('formatAgendaCountdown, agendaPrepUrl, agendaLine, and helper guards (#11338)', () => {
  const startMs = Date.parse(VALID_EVENT.startsAt);

  it('guards malformed inputs and sanitizes rendered countdown labels via cleanSingleLine', () => {
    expect(
      formatAgendaCountdown(
        null as unknown as string,
        VALID_EVENT.endsAt,
        startMs - 60_000,
        VIETNAMESE.agendaCountdown,
      ),
    ).toBeNull();
    expect(
      formatAgendaCountdown(
        VALID_EVENT.startsAt,
        123 as unknown as string,
        startMs - 60_000,
        VIETNAMESE.agendaCountdown,
      ),
    ).toBeNull();
    expect(
      formatAgendaCountdown(
        VALID_EVENT.startsAt,
        VALID_EVENT.endsAt,
        '123' as unknown as number,
        VIETNAMESE.agendaCountdown,
      ),
    ).toBeNull();
    expect(
      formatAgendaCountdown(
        VALID_EVENT.startsAt,
        VALID_EVENT.endsAt,
        startMs - 60_000,
        null as unknown as AgendaCountdownLabels,
      ),
    ).toBeNull();

    const tagChar = String.fromCodePoint(0xe0001);
    const dirtyLabels: AgendaCountdownLabels = {
      inProgress: `Đang\r\ndiễn ra\u202E\u0007\uD800${tagChar}`,
      startingSoon: 'Sắp\t bắt đầu\u200B\uFEFF',
      inMinutes: 'Còn\n {minutes}\u202E phút\u0007',
      inHours: 'Còn\t {hours}g\u2066',
      inHoursMinutes: 'Còn\r\n {hours}g\u200F {minutes}p\u2800',
    };
    expect(formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs, dirtyLabels)).toEqual({
      tone: 'in_progress',
      label: 'Đang diễn ra',
    });
    expect(
      formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs - 30_000, dirtyLabels),
    ).toEqual({
      tone: 'imminent',
      label: 'Sắp bắt đầu',
    });
    expect(
      formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs - 5 * 60_000, dirtyLabels),
    ).toEqual({
      tone: 'imminent',
      label: 'Còn 5 phút',
    });
    expect(
      formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs - 60 * 60_000, dirtyLabels),
    ).toEqual({
      tone: 'upcoming',
      label: 'Còn 1g',
    });
    expect(
      formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs - 90 * 60_000, dirtyLabels),
    ).toEqual({
      tone: 'upcoming',
      label: 'Còn 1g 30p',
    });

    const emptyLabel = {
      ...VIETNAMESE.agendaCountdown,
      inProgress: '  \u200B\u202E\u0007  ',
      inMinutes: 123 as unknown as string,
    };
    expect(formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs, emptyLabel)).toBeNull();
    expect(
      formatAgendaCountdown(VALID_EVENT.startsAt, VALID_EVENT.endsAt, startMs - 5 * 60_000, emptyLabel),
    ).toBeNull();
  });

  it('guards non-string inputs in agendaPrepUrl, agendaLine, and pure date/host helpers', () => {
    expect(agendaPrepUrl(null as unknown as string, PREV_MEETING_ID, 'dos')).toBeNull();
    expect(agendaPrepUrl(123 as unknown as string, PREV_MEETING_ID, 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', null as unknown as string, 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', {} as unknown as string, 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 123 as unknown as string)).toBeNull();

    expect(agendaLine(null as unknown as string, 'Untitled', VALID_EVENT)).toBe('');
    expect(agendaLine(VIETNAMESE.agendaLine, 'Untitled', null as unknown as AgendaEvent)).toBe('');
    expect(agendaLine(VIETNAMESE.agendaLine, 'Untitled', [] as unknown as AgendaEvent)).toBe('');
    expect(
      agendaLine(
        ENGLISH.agendaLine,
        null as unknown as string,
        {
          title: 123,
          startsAt: null,
          endsAt: null,
          joinHost: 456,
        } as unknown as AgendaEvent,
        999 as unknown as string,
      ),
    ).toBe('Starting soon:');
    expect(
      agendaLine(
        ENGLISH.agendaLine,
        ENGLISH.agendaUntitled,
        {
          title: undefined,
          startsAt: undefined,
          endsAt: undefined,
          joinHost: 'meet.google.com',
        } as unknown as AgendaEvent,
      ),
    ).toBe('Starting soon: (no title) (Google Meet)');

    const throwingEvent = Object.defineProperty({}, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    }) as unknown as AgendaEvent;
    expect(agendaLine(VIETNAMESE.agendaLine, VIETNAMESE.agendaUntitled, throwingEvent)).toBe('');

    expect(serviceOfHost(123 as unknown as string)).toBeNull();
    expect(formatPrepShortDate(null as unknown as string)).toBe('');
    expect(isPrepActionOverdue(123 as unknown as string, '2026-12-18')).toBe(false);
    expect(isPrepActionOverdue('2026-12-17', null as unknown as string)).toBe(false);
    expect(formatRecordingOptionsSummary(null as unknown as RecordingOptionsSummaryInput)).toBe('');
  });
});
