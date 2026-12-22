// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-deal-update.ts, meeting-customer-voice.ts, and meeting-project-status.ts (#11723):
// strict Gregorian calendar date validation, Date +7h overflow guards, invisible/tag/variation-selector/lone-surrogate
// and NFD Vietnamese bounds, canonical lowercase UUID citation mapping, bounded runtime scans, and Hermes regex safety.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_VOICE_CITES_MAX,
  CUSTOMER_VOICE_FACTS_PER_MEETING_MAX,
  CUSTOMER_VOICE_MEETINGS_MAX,
  CUSTOMER_VOICE_THEME_CHARS_MAX,
  DEAL_UPDATE_STEP_MAX,
  PROJECT_STATUS_CITES_MAX,
  PROJECT_STATUS_FACTS_PER_MEETING_MAX,
  PROJECT_STATUS_MEETINGS_MAX,
  PROJECT_STATUS_OPEN_PER_MEETING_MAX,
  PROJECT_STATUS_POINT_CHARS_MAX,
  customerVoiceEligibleCount,
  customerVoiceLines,
  customerVoiceTerms,
  customerVoiceThemeOf,
  dealUpdateTextProblem,
  projectStatusEligibleCount,
  projectStatusLines,
  projectStatusOpen,
  projectStatusPointOf,
  projectStatusTimeline,
  zCustomerVoiceTheme,
  zDealUpdateConfirm,
  zDealUpdateNextStep,
  zProjectStatusPoint,
  zProjectStatusRow,
  type CustomerVoiceFacts,
  type CustomerVoiceMeeting,
  type ProjectStatusFacts,
  type ProjectStatusMeeting,
} from '../src/index.ts';

const uuid = (n: number): string => `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f${String(n).padStart(4, '0')}`;

const cvMeeting = (n: number, over: Partial<CustomerVoiceMeeting> = {}): CustomerVoiceMeeting => ({
  meetingId: uuid(n),
  title: `Họp khách ${n}`,
  startedAt: '2026-12-10T02:00:00.000Z',
  facts: [`Khách ${n} phản hồi tiến độ`],
  hits: [],
  ...over,
});

const cvFacts = (meetings: CustomerVoiceMeeting[]): CustomerVoiceFacts => ({
  meetings,
  cut: false,
  empty: meetings.length === 0,
});

const psMeeting = (n: number, over: Partial<ProjectStatusMeeting> = {}): ProjectStatusMeeting => ({
  meetingId: uuid(n),
  title: `Họp dự án ${n}`,
  startedAt: '2026-12-10T02:00:00.000Z',
  facts: [{ kind: 'decision', text: `Chốt hạng mục ${n}` }],
  open: [],
  openMore: 0,
  ...over,
});

const psFacts = (meetings: ProjectStatusMeeting[]): ProjectStatusFacts => ({
  projectId: uuid(9999),
  meetings,
  cut: false,
  empty: meetings.length === 0,
});

describe('Hermes regex safety for deal-update, customer-voice, and project-status (#11723)', () => {
  it('contains zero Hermes-forbidden regex tokens in all three contract files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!'];
    for (const file of [
      '../src/meeting-deal-update.ts',
      '../src/meeting-customer-voice.ts',
      '../src/meeting-project-status.ts',
    ]) {
      const source = readFileSync(resolve(here, file), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${file} contains ${token}`).toBe(false);
      }
      expect(source.includes('\u2014'), `${file} contains em dash`).toBe(false);
    }
  });
});

describe('meeting-deal-update contract hardening (#11723)', () => {
  it('enforces real Gregorian calendar dates on zDealUpdateNextStep.shape.dueOn', () => {
    for (const bad of ['2026-02-29', '2026-02-31', '2026-13-01', '2026-00-10', '2026-04-31', '1900-02-29', '0000-01-01', '2026-2-5']) {
      expect(zDealUpdateNextStep.shape.dueOn.safeParse(bad).success, bad).toBe(false);
    }
    for (const good of ['2028-02-29', '2000-02-29', '2026-12-18', '2026-04-30', null]) {
      expect(zDealUpdateNextStep.shape.dueOn.safeParse(good).success, String(good)).toBe(true);
    }
  });

  it('bounds zDealUpdateNextStep.shape.text and rejects NUL/control/blank minutesKey in zDealUpdateConfirm', () => {
    expect(zDealUpdateNextStep.shape.text.safeParse('a'.repeat(DEAL_UPDATE_STEP_MAX * 4)).success).toBe(true);
    expect(zDealUpdateNextStep.shape.text.safeParse('a'.repeat(DEAL_UPDATE_STEP_MAX * 4 + 1)).success).toBe(false);

    for (const badKey of ['', '   ', '\t\n', 'k1\u0000', '\u0000k1', 'k1\n', 'k1\r', 'k1\x1f', 'k1\x7f', 'k1\x9f', 'k1\u2028', '\u200b', '\u{E0001}', '\uFE0F', '\ud800']) {
      expect(zDealUpdateConfirm.shape.minutesKey.safeParse(badKey).success, JSON.stringify(badKey)).toBe(false);
    }
    expect(zDealUpdateConfirm.shape.minutesKey.safeParse('k1').success).toBe(true);
    expect(zDealUpdateConfirm.shape.minutesKey.safeParse('a'.repeat(64)).success).toBe(true);
  });

  it('hardens dealUpdateTextProblem against non-string inputs, bad max bounds, invisible/tag/VS/lone-surrogate chars, and NFD Vietnamese', () => {
    for (const badClean of [null, undefined, 123, {}, '', '   ', '\u200b\u2060\ufeff', '\u{E0001}\u{E0061}\u{E007F}', '\uFE0E\uFE0F\u{E0100}', '\ud800', '\udc00', '\u202E\u3164\u2800']) {
      expect(dealUpdateTextProblem(badClean as unknown as string, DEAL_UPDATE_STEP_MAX), JSON.stringify(badClean)).toBe('EMPTY');
    }

    for (const badMax of [0, -0, -1, -100, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '160' as unknown as number]) {
      expect(dealUpdateTextProblem('Gửi báo giá cho khách', badMax), String(badMax)).toBe('TOO_LONG');
    }

    // NFD Vietnamese: 160 decomposed 'ế' (480 NFD code points) normalizes to 160 NFC code points and fits within 160.
    const nfd160 = 'e\u0302\u0301'.repeat(DEAL_UPDATE_STEP_MAX);
    expect(dealUpdateTextProblem(nfd160, DEAL_UPDATE_STEP_MAX)).toBeNull();
    expect(dealUpdateTextProblem(`${nfd160}a\u0301`, DEAL_UPDATE_STEP_MAX)).toBe('TOO_LONG');

    // Invisible chars cannot hide links or phone numbers in dealUpdateTextProblem.
    expect(dealUpdateTextProblem('Gọi 0901\u200B234\u{E0001}567', DEAL_UPDATE_STEP_MAX)).toBe('CONTACT');
    expect(dealUpdateTextProblem('Xem acme\uFE0F.com', DEAL_UPDATE_STEP_MAX)).toBe('LINK');
    expect(dealUpdateTextProblem('Gửi\u200B báo\u{E0001} giá\uFE0F mới\ud800', DEAL_UPDATE_STEP_MAX)).toBeNull();
  });
});

describe('meeting-customer-voice hardening (#11723)', () => {
  it('rejects impossible Gregorian dates and avoids Date +7h RangeError overflow in vnDay via customerVoiceLines', () => {
    const cases: Array<[string, string]> = [
      ['2026-02-29T02:00:00.000Z', ''],
      ['2026-02-31T02:00:00.000Z', ''],
      ['2026-04-31T02:00:00.000Z', ''],
      ['2026-13-01T02:00:00.000Z', ''],
      ['0000-01-01T00:00:00.000Z', ''],
      ['+275760-09-13T00:00:00.000Z', ''],
      ['+275760-09-12T20:00:00.000Z', ''],
      ['9999-12-31T20:00:00.000Z', ''],
      ['9999-12-31T16:59:59.999Z', '9999-12-31'],
      ['2028-02-29T02:00:00.000Z', '2028-02-29'],
      ['2028-02-29T18:30:00.000Z', '2028-03-01'],
      ['2026-12-11T00:30:00+07:00', '2026-12-11'],
      ['not-a-date', ''],
    ];
    for (const [startedAt, expected] of cases) {
      const lines = customerVoiceLines(cvFacts([cvMeeting(1, { startedAt })]));
      expect(lines[0]?.date, startedAt).toBe(expected);
    }
    expect(customerVoiceLines(cvFacts([cvMeeting(1, { startedAt: null as unknown as string })]))[0]?.date).toBe('');
  });

  it('canonicalizes meetingId case/whitespace, validates text, guards malformed cites/arrays, and caps at CUSTOMER_VOICE_CITES_MAX', () => {
    const upperId = uuid(1).toUpperCase();
    const lowerId = uuid(1).toLowerCase();
    const data = cvFacts([
      cvMeeting(1, { meetingId: upperId, facts: ['Khách chê giá', 'Khách cần giao nhanh'] }),
      cvMeeting(2, { meetingId: uuid(2).toLowerCase(), facts: ['Khách hỏi bảo hành'] }),
    ]);
    const lines = [
      { n: 1, meetingId: lowerId, text: 'Khách chê giá', meeting: 1, date: '2026-12-10' },
      { n: 2, meetingId: `  ${upperId}  `, text: 'Khách cần giao nhanh', meeting: 1, date: '2026-12-10' },
      { n: 3, meetingId: uuid(2).toUpperCase(), text: 'Khách hỏi bảo hành', meeting: 2, date: '2026-12-10' },
    ];

    const theme = customerVoiceThemeOf('Khách nêu giá và bảo hành.', [1, 2, 3, Number.NaN, 1.5, -1, 0, '1' as unknown as number], lines, data);
    expect(theme).not.toBeNull();
    expect(theme?.count).toBe(2);
    expect(theme?.meetings.map((m) => m.meetingId.toLowerCase())).toEqual([lowerId, uuid(2).toLowerCase()]);
    expect(zCustomerVoiceTheme.safeParse(theme).success).toBe(true);

    // Invalid texts fail closed to null.
    for (const badText of [null, undefined, 42, '', '   ', '\u200b\u{E0001}\uFE0F\ud800', 'a'.repeat(CUSTOMER_VOICE_THEME_CHARS_MAX + 1)]) {
      expect(customerVoiceThemeOf(badText as unknown as string, [1], lines, data), JSON.stringify(badText)).toBeNull();
    }

    // Malformed arrays/facts fail closed to null.
    expect(customerVoiceThemeOf('Hợp lệ', null as unknown as number[], lines, data)).toBeNull();
    expect(customerVoiceThemeOf('Hợp lệ', [1], null as unknown as typeof lines, data)).toBeNull();
    expect(customerVoiceThemeOf('Hợp lệ', [1], lines, null as unknown as CustomerVoiceFacts)).toBeNull();

    // Stops at CUSTOMER_VOICE_CITES_MAX.
    const many = cvFacts(Array.from({ length: 10 }, (_, i) => cvMeeting(i + 1)));
    const manyLines = customerVoiceLines(many);
    const capped = customerVoiceThemeOf('Chủ đề chung', manyLines.map((l) => l.n), manyLines, many);
    expect(capped?.count).toBe(CUSTOMER_VOICE_CITES_MAX);
    expect(capped?.meetings).toHaveLength(CUSTOMER_VOICE_CITES_MAX);
  });

  it('bounds direct runtime scans in customerVoiceLines, customerVoiceEligibleCount, and customerVoiceTerms', () => {
    const overMeetings = cvFacts(
      Array.from({ length: CUSTOMER_VOICE_MEETINGS_MAX + 15 }, (_, i) =>
        cvMeeting(i + 1, {
          facts: Array.from({ length: CUSTOMER_VOICE_FACTS_PER_MEETING_MAX + 5 }, (__, j) => `Ý ${i}-${j}`),
          hits: [
            { term: 'không hợp lệ 0', count: 0 },
            { term: 'không hợp lệ âm', count: -3 },
            { term: 'không hợp lệ NaN', count: Number.NaN },
            { term: 'không hợp lệ Inf', count: Number.POSITIVE_INFINITY },
            { term: 'không hợp lệ frac', count: 0.5 },
            { term: '\u200b', count: 5 },
            ...Array.from({ length: 25 }, (__, h) => ({ term: `từ ${h}`, count: h + 1 })),
          ],
        }),
      ),
    );

    expect(customerVoiceEligibleCount(overMeetings)).toBe(CUSTOMER_VOICE_MEETINGS_MAX * CUSTOMER_VOICE_FACTS_PER_MEETING_MAX);
    const lines = customerVoiceLines(overMeetings);
    expect(new Set(lines.map((l) => l.meetingId)).size).toBeLessThanOrEqual(CUSTOMER_VOICE_MEETINGS_MAX);

    const terms = customerVoiceTerms(overMeetings);
    expect(terms).toHaveLength(CUSTOMER_VOICE_MEETINGS_MAX);
    for (const row of terms) {
      expect(row.hits).toHaveLength(20);
      expect(row.hits[0]).toEqual({ term: 'từ 24', count: 25 });
      expect(row.hits.at(-1)).toEqual({ term: 'từ 5', count: 6 });
    }

    // Meeting whose hits are all non-finite / <= 0 is omitted.
    const onlyBadHits = cvFacts([
      cvMeeting(1, {
        hits: [
          { term: 'giá', count: 0 },
          { term: 'đối thủ', count: -1 },
          { term: 'tiến độ', count: Number.NaN },
        ],
      }),
    ]);
    expect(customerVoiceTerms(onlyBadHits)).toEqual([]);

    // Malformed top-level / nested inputs never throw.
    expect(customerVoiceEligibleCount(null as unknown as CustomerVoiceFacts)).toBe(0);
    expect(customerVoiceLines(null as unknown as CustomerVoiceFacts)).toEqual([]);
    expect(customerVoiceTerms(null as unknown as CustomerVoiceFacts)).toEqual([]);
    expect(customerVoiceLines(cvFacts([cvMeeting(1, { facts: null as unknown as string[] })]))).toEqual([]);
    expect(customerVoiceTerms(cvFacts([cvMeeting(1, { hits: null as unknown as CustomerVoiceMeeting['hits'] })]))).toEqual([]);
  });
});

describe('meeting-project-status hardening (#11723)', () => {
  it('rejects impossible Gregorian dates and avoids Date +7h RangeError overflow in vnDay via projectStatusLines', () => {
    const cases: Array<[string, string]> = [
      ['2026-02-29T02:00:00.000Z', ''],
      ['2026-02-31T02:00:00.000Z', ''],
      ['2026-13-01T02:00:00.000Z', ''],
      ['+275760-09-13T00:00:00.000Z', ''],
      ['+275760-09-12T20:00:00.000Z', ''],
      ['9999-12-31T20:00:00.000Z', ''],
      ['9999-12-31T16:59:59.999Z', '9999-12-31'],
      ['2028-02-29T02:00:00.000Z', '2028-02-29'],
      ['2028-02-29T18:30:00.000Z', '2028-03-01'],
      ['invalid', ''],
    ];
    for (const [startedAt, expected] of cases) {
      const lines = projectStatusLines(psFacts([psMeeting(1, { startedAt })]));
      expect(lines[0]?.date, startedAt).toBe(expected);
    }
    expect(projectStatusLines(psFacts([psMeeting(1, { startedAt: undefined as unknown as string })]))[0]?.date).toBe('');
  });

  it('canonicalizes UUIDs, validates text, guards malformed cites, and caps at PROJECT_STATUS_CITES_MAX in projectStatusPointOf', () => {
    const upperId = uuid(1).toUpperCase();
    const lowerId = uuid(1).toLowerCase();
    const data = psFacts([
      psMeeting(1, { meetingId: upperId }),
      psMeeting(2, { meetingId: uuid(2).toLowerCase() }),
    ]);
    const lines = [
      { n: 1, meetingId: lowerId, kind: 'decision' as const, text: 'Chốt hạng mục 1', meeting: 1, date: '2026-12-10' },
      { n: 2, meetingId: ` ${upperId} `, kind: 'decision' as const, text: 'Chốt hạng mục 1b', meeting: 1, date: '2026-12-10' },
      { n: 3, meetingId: uuid(2).toUpperCase(), kind: 'decision' as const, text: 'Chốt hạng mục 2', meeting: 2, date: '2026-12-10' },
    ];

    const point = projectStatusPointOf('Hai hạng mục đã chốt.', [1, 2, 3, Number.NaN, 2.5, 0, -2, '1' as unknown as number], lines, data);
    expect(point).not.toBeNull();
    expect(point?.count).toBe(2);
    expect(point?.meetings.map((m) => m.meetingId.toLowerCase())).toEqual([lowerId, uuid(2).toLowerCase()]);
    expect(zProjectStatusPoint.safeParse(point).success).toBe(true);

    for (const badText of [null, undefined, '', '   ', '\u200b\u{E0001}\uFE0F\ud800', 'x'.repeat(PROJECT_STATUS_POINT_CHARS_MAX + 1)]) {
      expect(projectStatusPointOf(badText as unknown as string, [1], lines, data), JSON.stringify(badText)).toBeNull();
    }

    expect(projectStatusPointOf('Hợp lệ', null as unknown as number[], lines, data)).toBeNull();
    expect(projectStatusPointOf('Hợp lệ', [1], null as unknown as typeof lines, data)).toBeNull();
    expect(projectStatusPointOf('Hợp lệ', [1], lines, null as unknown as ProjectStatusFacts)).toBeNull();

    const many = psFacts(Array.from({ length: 10 }, (_, i) => psMeeting(i + 1)));
    const manyLines = projectStatusLines(many);
    const capped = projectStatusPointOf('Tiến độ ổn.', manyLines.map((l) => l.n), manyLines, many);
    expect(capped?.count).toBe(PROJECT_STATUS_CITES_MAX);
    expect(capped?.meetings).toHaveLength(PROJECT_STATUS_CITES_MAX);
  });

  it('clamps malformed openMore values and bounds runtime scans in projectStatusTimeline, projectStatusOpen, and projectStatusEligibleCount', () => {
    // Non-finite, negative, and fractional openMore values are clamped cleanly.
    const openRows = projectStatusOpen(
      psFacts([
        psMeeting(1, { open: ['Gọi 0901 234 567'], openMore: -10 }),
        psMeeting(2, { open: ['Hoàn thiện tài liệu'], openMore: Number.NaN }),
        psMeeting(3, { open: ['Gửi hợp đồng'], openMore: Number.POSITIVE_INFINITY }),
        psMeeting(4, { open: [], openMore: 3.9 }),
        psMeeting(5, { open: [], openMore: -5 }),
        psMeeting(6, { open: [], openMore: Number.NEGATIVE_INFINITY }),
      ]),
    );
    expect(openRows.map((r) => [r.meetingId, r.texts, r.more])).toEqual([
      [uuid(1), [], 1],
      [uuid(2), ['Hoàn thiện tài liệu'], 0],
      [uuid(3), ['Gửi hợp đồng'], 0],
      [uuid(4), [], 3],
    ]);
    for (const row of openRows) {
      expect(zProjectStatusRow.safeParse(row).success).toBe(true);
    }

    // Over-limit direct runtime inputs are bounded to PROJECT_STATUS_MEETINGS_MAX and PROJECT_STATUS_FACTS_PER_MEETING_MAX.
    const overMeetings = psFacts(
      Array.from({ length: PROJECT_STATUS_MEETINGS_MAX + 10 }, (_, i) =>
        psMeeting(i + 1, {
          facts: Array.from({ length: PROJECT_STATUS_FACTS_PER_MEETING_MAX + 6 }, (__, j) => ({
            kind: 'decision' as const,
            text: `Quyết định ${i}-${j}`,
          })),
          open: Array.from({ length: PROJECT_STATUS_OPEN_PER_MEETING_MAX + 4 }, (__, k) => `Việc ${i}-${k}`),
          openMore: 2,
        }),
      ),
    );
    expect(projectStatusEligibleCount(overMeetings)).toBe(PROJECT_STATUS_MEETINGS_MAX * PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(projectStatusTimeline(overMeetings)).toHaveLength(PROJECT_STATUS_MEETINGS_MAX);
    const boundedOpenRows = projectStatusOpen(overMeetings);
    expect(boundedOpenRows).toHaveLength(PROJECT_STATUS_MEETINGS_MAX);
    expect(boundedOpenRows[0]?.texts).toHaveLength(PROJECT_STATUS_OPEN_PER_MEETING_MAX);
    expect(boundedOpenRows[0]?.more).toBe(6);

    // Malformed top-level / nested inputs fail safely without throwing.
    expect(projectStatusEligibleCount(null as unknown as ProjectStatusFacts)).toBe(0);
    expect(projectStatusLines(null as unknown as ProjectStatusFacts)).toEqual([]);
    expect(projectStatusTimeline(null as unknown as ProjectStatusFacts)).toEqual([]);
    expect(projectStatusOpen(null as unknown as ProjectStatusFacts)).toEqual([]);
    expect(projectStatusTimeline(psFacts([psMeeting(1, { facts: null as unknown as ProjectStatusMeeting['facts'] })]))).toEqual([]);
    expect(projectStatusOpen(psFacts([psMeeting(1, { open: null as unknown as string[], openMore: 0 })]))).toEqual([]);
  });
});
