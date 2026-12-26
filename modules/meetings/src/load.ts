// SPDX-License-Identifier: AGPL-3.0-only
// The week's meeting load for an owner or an admin (#4770, plan docs/plan/meetings.md L17): how many meetings and minutes each member spent in a week, and the recurring series that may be worth trimming.
//
// meetings.load.week   for a week (this one, or up to 12 back; Monday to Sunday, Vietnam time): per member the meetings they were in (as the recorder, or a reader the recorder added) and the minutes those
//                      took (an overlap counted once), most first; and the series (the meetings of one recurring event, see series.ts) with at least 3 meetings in the last 8 weeks (the last day left out: its minutes may not be out yet) and at least one signal
//                      code decides from fixed numbers: nobody but the recorder in half of them or more (only an attendees-only meeting can be told so: an org-wide one is read by everyone and has no reader rows), published minutes in fewer than half, open published items piling up (3 or more in each of the last two).
//
// Everything is read in the caller's own transaction, so the row security every member has applies to an owner and an admin as well: a meeting the caller is no reader of is not counted, not even that it exists (an
// owner's compliance list, meetings.meeting.owner_list, is metadata for deleting a meeting and shows no reader or length). Attendance is only what Ludy knows, the recorder and the readers the recorder added to an
// attendees-only meeting; for an org-wide meeting only the recorder is counted, and who joined the call is not known. A meeting with no length (not recorded, or not ended) and one past its text date (gone for every reader) count for nothing. A series is told by its latest meeting's title and id,
// which a reader of that meeting already has; no transcript, summary, decision or item text is read into the answer. No model call, nothing stored; the read is a sensitive one, so it leaves an audit row (who asked, a hash of the input) before it runs.
import { sql } from 'kysely';
import {
  LOAD_ITEMS_PILING,
  LOAD_SERIES_MAX,
  LOAD_SERIES_MIN_MEETINGS,
  LOAD_SERIES_WEEKS,
  zLoadWeek,
  zLoadWeekInput,
  type LoadMember,
  type LoadSeries,
  type LoadSignal,
  type LoadWeek,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vnDay, vnDayStart } from './retention.ts';
import { openItemsOfBatch } from './series.ts';
import { occupiedMinutes } from './today.ts';
import { clockNow, stripUnsafeUnicode, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
// Match recorder upper bound (24 hours) so extreme or non-finite durations cannot overflow date math.
export const MAX_MEETING_SECONDS = 24 * 3_600;
// Keep Vietnam (+07:00) calendar-day conversions inside 4-digit ISO years (0001-01-01 to 9999-12-31).
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const MAX_ISO_DAY_MS = Date.parse('9999-12-31T00:00:00Z');
// Most rows read for the week and for the series window: a safety cap, far above what a small business records.
const WEEK_ROWS_MAX = 5_000;
const SERIES_ROWS_MAX = 2_000;
// Most series looked at (each takes two reads of open items), the ones with most meetings first.
const SERIES_LOOKED_AT_MAX = 30;
// Max UUIDs per sequential = ANY(...::uuid[]) query batch on ctx.trx.
export const UUID_LOOKUP_BATCH_MAX = 500;
// Strip variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), invisible Hangul/Mongolian/Braille fillers,
// and Mongolian free variation selectors (U+180B..U+180D kept outside [...] for lint) in addition to stripUnsafeUnicode.
const EXTRA_INVISIBLE_RE = /(?:[\u115f\u1160\u180e\u180f\u2800\u3164\uffa0]|[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\u180b|\u180c|\u180d)+/gu;

function readProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function canonicalId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Strips lone surrogates, controls, BiDi/zero-width invisibles, tags, variation selectors, and invisible fillers, collapses whitespace, composes NFC, and trims. */
export function cleanLoadTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeUnicode(raw)
    .replace(EXTRA_INVISIBLE_RE, '')
    .replace(/[\p{Zl}\p{Zp}\s]+/gu, ' ')
    .normalize('NFC')
    .trim();
}

function isValidDate(value: unknown): value is Date {
  if (!(value instanceof Date)) return false;
  try {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
  } catch {
    return false;
  }
}

function parseValidDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return isValidDate(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const date = new Date(value);
  return isValidDate(date) ? date : null;
}

function safeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normalizeDurationSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.round(value);
  if (!Number.isFinite(rounded) || rounded <= 0) return null;
  return Math.min(rounded, MAX_MEETING_SECONDS);
}

function cmpAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpDesc(a: string, b: string): number {
  return b < a ? -1 : b > a ? 1 : 0;
}

function compareMeetingsNewestFirst(a: HeldMeeting, b: HeldMeeting): number {
  return b.startedAt.getTime() - a.startedAt.getTime() || cmpDesc(a.id, b.id);
}

function uniqueNonBlankIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = canonicalId(raw);
    if (id !== '' && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** The first `max` of rows read with one row more than the cap, and whether the read was cut (#7420): a cap is said, not silent. Pure. */
export function capRows<T>(rows: readonly T[], max: number): { rows: T[]; cut: boolean } {
  const limit = max === Number.POSITIVE_INFINITY ? rows.length : safeNonNegInt(max);
  return { rows: rows.slice(0, limit), cut: rows.length > limit };
}

/** A held meeting, as the figures need it. */
export interface HeldMeeting {
  id: string;
  recorderUserId: string;
  startedAt: Date;
  // How long it ran, in seconds; null when nothing says (never ended, no length).
  seconds: number | null;
}

/** The length of a meeting in seconds: the recorded length, else the end minus the start; null when neither exists or it is not positive. */
export function lengthSeconds(row: { started_at: Date | string | null; ended_at: Date | string | null; length_seconds: number | null }): number | null {
  const recorded = normalizeDurationSeconds(readProp(row, 'length_seconds'));
  if (recorded !== null) return recorded;
  const startedAt = parseValidDate(readProp(row, 'started_at'));
  const endedAt = parseValidDate(readProp(row, 'ended_at'));
  if (startedAt === null || endedAt === null) return null;
  return normalizeDurationSeconds((endedAt.getTime() - startedAt.getTime()) / 1000);
}

/** The week a `weeksBack` count names, as Vietnam calendar days: the Monday, the Sunday and the Monday after (exclusive end). */
export function weekBounds(now: Date, weeksBack: number): { start: string; last: string; end: string } {
  if (!isValidDate(now)) throw new DomainError('INVALID', 422, 'Invalid reference date');
  const today = Date.parse(`${vnDay(now)}T00:00:00Z`);
  if (!Number.isFinite(today)) throw new DomainError('INVALID', 422, 'Invalid reference date');
  const sinceMonday = (new Date(today).getUTCDay() + 6) % WEEK_DAYS;
  const mondayOfNow = today - sinceMonday * DAY_MS;
  const maxWeeksBack = Math.max(0, Math.floor((mondayOfNow - MIN_VALID_DATE_MS) / (WEEK_DAYS * DAY_MS)));
  const safeWeeksBack = Math.min(safeNonNegInt(weeksBack), maxWeeksBack);
  const start = mondayOfNow - safeWeeksBack * WEEK_DAYS * DAY_MS;
  const last = start + (WEEK_DAYS - 1) * DAY_MS;
  const end = start + WEEK_DAYS * DAY_MS;
  if (!Number.isFinite(start) || start < MIN_VALID_DATE_MS || end > MAX_ISO_DAY_MS) {
    throw new DomainError('INVALID', 422, 'Week bounds out of supported range');
  }
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { start: day(start), last: day(last), end: day(end) };
}

/**
 * Each person's week: the meetings they were in (the recorder, and the readers the recorder added) and the minutes those took, an overlap counted once. A meeting with no length counts for nothing. Most minutes
 * first, then by id. Pure.
 */
export function memberFigures(meetings: readonly HeldMeeting[], readersOf: ReadonlyMap<string, readonly string[]>): LoadMember[] {
  const normalizedReaders = new Map<string, string[]>();
  if (typeof readersOf === 'object' && readersOf !== null && typeof readersOf.entries === 'function') {
    try {
      for (const [rawMeetingId, rawList] of readersOf.entries()) {
        const meetingId = canonicalId(rawMeetingId);
        if (meetingId === '' || !Array.isArray(rawList)) continue;
        let bucket = normalizedReaders.get(meetingId);
        for (let i = 0; i < rawList.length; i += 1) {
          let rawReaderId: unknown;
          try {
            rawReaderId = rawList[i];
          } catch {
            continue;
          }
          const readerId = canonicalId(rawReaderId);
          if (readerId === '') continue;
          if (!bucket) {
            bucket = [];
            normalizedReaders.set(meetingId, bucket);
          }
          bucket.push(readerId);
        }
      }
    } catch {
      // Ignore malformed map iterators safely.
    }
  }
  const byMember = new Map<string, Array<{ startsAt: string; endsAt: string }>>();
  if (!Array.isArray(meetings)) return [];
  for (let i = 0; i < meetings.length; i += 1) {
    let meeting: unknown;
    try {
      meeting = meetings[i];
    } catch {
      continue;
    }
    const meetingId = canonicalId(readProp(meeting, 'id'));
    if (meetingId === '') continue;
    const startedAt = readProp(meeting, 'startedAt');
    if (!isValidDate(startedAt)) continue;
    const seconds = normalizeDurationSeconds(readProp(meeting, 'seconds'));
    if (seconds === null) continue;
    const endMs = startedAt.getTime() + seconds * 1000;
    if (!Number.isFinite(endMs)) continue;
    const endDate = new Date(endMs);
    if (!Number.isFinite(endDate.getTime())) continue;
    const span = { startsAt: startedAt.toISOString(), endsAt: endDate.toISOString() };
    const participants = new Set<string>();
    const recorderId = canonicalId(readProp(meeting, 'recorderUserId'));
    if (recorderId !== '') participants.add(recorderId);
    for (const readerId of normalizedReaders.get(meetingId) ?? []) {
      participants.add(readerId);
    }
    for (const userId of participants) {
      const spans = byMember.get(userId);
      if (spans) spans.push(span);
      else byMember.set(userId, [span]);
    }
  }
  return [...byMember]
    .map(([userId, spans]): LoadMember => ({ userId, meetings: spans.length, minutes: occupiedMinutes(spans) }))
    .sort((a, b) => b.minutes - a.minutes || cmpAsc(a.userId, b.userId));
}

/** A meeting of a series, as the signals need it. */
export interface SeriesMeeting extends HeldMeeting {
  title: string;
  // An org-wide meeting is read by everyone, so it has no reader rows and who attended is unknown: it never counts as one the recorder sat alone in.
  orgWide: boolean;
  // Readers the recorder added to an attendees-only meeting (the recorder is not counted).
  readers: number;
  // Whether anything is published for it: a summary, a decision or an action item.
  published: boolean;
}

/**
 * What the signals say about one series, or null when there are too few meetings or no signal. `openLatestTwo` is the number of open published items of its last two meetings, latest first. Pure.
 */
export function assessSeries(seriesId: string, meetings: readonly SeriesMeeting[], openLatestTwo: readonly [number, number]): LoadSeries | null {
  const normalizedSeriesId = canonicalId(seriesId);
  if (normalizedSeriesId === '' || !Array.isArray(meetings)) return null;
  const validMeetings: SeriesMeeting[] = [];
  for (let i = 0; i < meetings.length; i += 1) {
    let raw: unknown;
    try {
      raw = meetings[i];
    } catch {
      continue;
    }
    const id = canonicalId(readProp(raw, 'id'));
    if (id === '') continue;
    const startedAt = readProp(raw, 'startedAt');
    if (!isValidDate(startedAt)) continue;
    validMeetings.push({
      id,
      recorderUserId: canonicalId(readProp(raw, 'recorderUserId')),
      startedAt,
      seconds: normalizeDurationSeconds(readProp(raw, 'seconds')),
      title: cleanLoadTitle(readProp(raw, 'title')),
      orgWide: readProp(raw, 'orgWide') === true,
      readers: safeNonNegInt(readProp(raw, 'readers')),
      published: readProp(raw, 'published') === true,
    });
  }
  if (validMeetings.length < LOAD_SERIES_MIN_MEETINGS) return null;
  const latest = [...validMeetings].sort(compareMeetingsNewestFirst)[0];
  if (!latest) return null;
  const soloMeetings = validMeetings.filter((m) => !m.orgWide && m.readers === 0).length;
  const withMinutes = validMeetings.filter((m) => m.published).length;
  const open0 = safeNonNegInt(readProp(openLatestTwo, '0'));
  const open1 = safeNonNegInt(readProp(openLatestTwo, '1'));
  const signals: LoadSignal[] = [];
  if (soloMeetings * 2 >= validMeetings.length) signals.push('few_people');
  if (withMinutes * 2 < validMeetings.length) signals.push('no_minutes');
  if (open0 >= LOAD_ITEMS_PILING && open1 >= LOAD_ITEMS_PILING) signals.push('items_piling');
  if (signals.length === 0) return null;
  const lengths = validMeetings.flatMap((m) => (m.seconds !== null ? [m.seconds] : []));
  const averageMinutes = lengths.length === 0 ? 0 : Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length / 60);
  return {
    seriesId: normalizedSeriesId,
    latestMeetingId: latest.id,
    title: latest.title,
    meetings: validMeetings.length,
    averageMinutes,
    soloMeetings,
    withMinutes,
    openItems: [open0, open1],
    signals,
  };
}

// The readers of each meeting among `ids`, read under the caller's own row security (a reader row of a meeting the caller does not read is not there).
async function readersByMeeting(trx: Trx, orgId: string, ids: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const canonicalOrgId = canonicalId(orgId);
  const uniqueIds = uniqueNonBlankIds(ids);
  for (let i = 0; i < uniqueIds.length; i += UUID_LOOKUP_BATCH_MAX) {
    const chunk = uniqueIds.slice(i, i + UUID_LOOKUP_BATCH_MAX);
    const rows = await trx
      .selectFrom('ludy_meetings.meeting_reader')
      .select(['meeting_id', 'user_id'])
      .where('org_id', '=', canonicalOrgId)
      .where(sql<boolean>`meeting_id = ANY(${sql.val(chunk)}::uuid[])`)
      .execute();
    for (const row of rows) {
      const meetingId = canonicalId(readProp(row, 'meeting_id'));
      const userId = canonicalId(readProp(row, 'user_id'));
      if (meetingId === '' || userId === '') continue;
      const list = out.get(meetingId);
      if (list) list.push(userId);
      else out.set(meetingId, [userId]);
    }
  }
  return out;
}

async function publishedMeetingIds(trx: Trx, orgId: string, ids: readonly string[]): Promise<Set<string>> {
  const published = new Set<string>();
  const canonicalOrgId = canonicalId(orgId);
  const uniqueIds = uniqueNonBlankIds(ids);
  for (let i = 0; i < uniqueIds.length; i += UUID_LOOKUP_BATCH_MAX) {
    const chunk = uniqueIds.slice(i, i + UUID_LOOKUP_BATCH_MAX);
    const results = await trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('meeting_id')
      .distinct()
      .where('org_id', '=', canonicalOrgId)
      .where('stage', '=', 'published')
      .where(sql<boolean>`meeting_id = ANY(${sql.val(chunk)}::uuid[])`)
      .execute();
    for (const r of results) {
      const meetingId = canonicalId(readProp(r, 'meeting_id'));
      if (meetingId !== '') published.add(meetingId);
    }
    const remaining = chunk.filter((id) => !published.has(id));
    if (remaining.length === 0) continue;
    const items = await trx
      .selectFrom('ludy_meetings.action_item')
      .select('meeting_id')
      .distinct()
      .where('org_id', '=', canonicalOrgId)
      .where('stage', '=', 'published')
      .where(sql<boolean>`meeting_id = ANY(${sql.val(remaining)}::uuid[])`)
      .execute();
    for (const r of items) {
      const meetingId = canonicalId(readProp(r, 'meeting_id'));
      if (meetingId !== '') published.add(meetingId);
    }
  }
  return published;
}

export const loadWeek = defineQuery({
  name: 'meetings.load.week',
  input: zLoadWeekInput,
  access: ['owner', 'admin'],
  sensitive: true,
  handler: async (ctx, input): Promise<LoadWeek> => {
    userOf(ctx.actor);
    const orgId = canonicalId(ctx.orgId);
    const now = clockNow(ctx);
    const week = weekBounds(now, input.weeksBack);
    // A meeting whose text period has ended is gone for every reader (as in openMeeting); the nightly purge may not have run yet.
    const today = vnDay(now);
    const base = () =>
      ctx.trx
        .selectFrom('ludy_meetings.meeting as m')
        .select(['m.id', 'm.recorder_user_id', 'm.title', 'm.visibility', 'm.series_id', 'm.started_at', 'm.ended_at', 'm.length_seconds'])
        .where('m.org_id', '=', orgId)
        .where('m.started_at', 'is not', null)
        .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]));
    const held = (row: {
      id: string;
      recorder_user_id: string;
      started_at: Date | string | null;
      ended_at: Date | string | null;
      length_seconds: number | null;
    }): HeldMeeting | null => {
      const id = canonicalId(readProp(row, 'id'));
      const startedAt = parseValidDate(readProp(row, 'started_at'));
      const recorderUserId = canonicalId(readProp(row, 'recorder_user_id'));
      if (id === '' || startedAt === null || recorderUserId === '') return null;
      return {
        id,
        recorderUserId,
        startedAt,
        seconds: lengthSeconds(row),
      };
    };

    const weekRead = capRows(
      await base()
        .where('m.started_at', '>=', new Date(vnDayStart(week.start)))
        .where('m.started_at', '<', new Date(vnDayStart(week.end)))
        .orderBy('m.started_at')
        .orderBy('m.id')
        .limit(WEEK_ROWS_MAX + 1)
        .execute(),
      WEEK_ROWS_MAX,
    );
    const weekRows = weekRead.rows;
    const seriesRead = capRows(
      await base()
        .where('m.series_id', 'is not', null)
        .where('m.started_at', '>=', new Date(now.getTime() - LOAD_SERIES_WEEKS * WEEK_DAYS * DAY_MS))
        .where('m.started_at', '<=', new Date(now.getTime() - DAY_MS))
        .orderBy('m.started_at', 'desc')
        .orderBy('m.id')
        .limit(SERIES_ROWS_MAX + 1)
        .execute(),
      SERIES_ROWS_MAX,
    );
    const seriesRows = seriesRead.rows;

    const weekMeetings = weekRows.flatMap((row) => {
      const meeting = held(row);
      return meeting === null ? [] : [meeting];
    });

    // The series with enough meetings, the ones with most meetings first.
    const bySeries = new Map<string, Array<{ row: (typeof seriesRows)[number]; meeting: HeldMeeting }>>();
    for (const row of seriesRows) {
      const seriesId = canonicalId(readProp(row, 'series_id'));
      if (seriesId === '') continue;
      const meeting = held(row);
      if (meeting === null) continue;
      const list = bySeries.get(seriesId);
      if (list) list.push({ row, meeting });
      else bySeries.set(seriesId, [{ row, meeting }]);
    }
    const eligible = [...bySeries]
      .filter(([, rows]) => rows.length >= LOAD_SERIES_MIN_MEETINGS)
      .sort((a, b) => b[1].length - a[1].length || cmpAsc(a[0], b[0]));
    const looked = capRows(eligible, SERIES_LOOKED_AT_MAX);
    const candidates = looked.rows;
    const seriesIds = uniqueNonBlankIds(candidates.flatMap(([, rows]) => rows.map(({ meeting }) => meeting.id)));

    const readers = await readersByMeeting(ctx.trx, orgId, [...weekMeetings.filter((m) => m.seconds !== null).map((m) => m.id), ...seriesIds]);
    const published = await publishedMeetingIds(ctx.trx, orgId, seriesIds);

    const members = memberFigures(weekMeetings, readers);
    const prepared = candidates.map(([seriesId, rows]) => {
      const meetings: SeriesMeeting[] = rows.map(({ row, meeting }) => ({
        ...meeting,
        title: cleanLoadTitle(readProp(row, 'title')),
        orgWide: readProp(row, 'visibility') === 'org',
        readers: new Set((readers.get(meeting.id) ?? []).filter((id) => id !== meeting.recorderUserId)).size,
        published: published.has(meeting.id),
      }));
      const [first, second] = [...meetings].sort(compareMeetingsNewestFirst);
      return { seriesId, meetings, first, second };
    });
    const openByMeeting = await openItemsOfBatch(
      ctx.trx,
      orgId,
      prepared.flatMap(({ first, second }) => [...(first ? [first.id] : []), ...(second ? [second.id] : [])]),
    );
    const openCountByMeeting = new Map<string, number>();
    for (const [rawMeetingId, list] of openByMeeting.entries()) {
      const meetingId = canonicalId(rawMeetingId);
      if (meetingId === '') continue;
      openCountByMeeting.set(meetingId, (openCountByMeeting.get(meetingId) ?? 0) + list.length);
    }
    const series: LoadSeries[] = [];
    for (const { seriesId, meetings, first, second } of prepared) {
      const open: [number, number] = [first ? (openCountByMeeting.get(first.id) ?? 0) : 0, second ? (openCountByMeeting.get(second.id) ?? 0) : 0];
      const assessed = assessSeries(seriesId, meetings, open);
      if (assessed) series.push(assessed);
    }
    series.sort((a, b) => b.signals.length - a.signals.length || b.meetings - a.meetings || cmpAsc(a.seriesId, b.seriesId));
    const listed = series.slice(0, LOAD_SERIES_MAX);

    return zLoadWeek.parse({
      weeksBack: input.weeksBack,
      weekStart: week.start,
      weekEnd: week.last,
      meetings: weekMeetings.filter((m) => m.seconds !== null).length,
      personMinutes: members.reduce((sum, m) => sum + m.minutes, 0),
      members,
      series: listed,
      seriesCut: series.length > LOAD_SERIES_MAX,
      // Said only when a read hit its cap (#7420): the week's meetings, the series window, or the series looked at.
      ...(weekRead.cut || seriesRead.cut || looked.cut ? { readCut: true } : {}),
    });
  },
});

export const loadQueries = [loadWeek];
