// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting (#4955, plan docs/plan/meetings.md L28): the recorder puts up to five short plain-text labels on a meeting, and the meetings list filters by them, so a business with no CRM data can group
// "everything about this client". A label is meant to hold no transcript text and no name of a person: the text is checked by code (`labelProblem`: no line break, no "@", no run of seven digits), but that is a first line only, and a label is personal data like a meeting title (#4964): the finder and the erasure reach it. Who may read, add
// and remove is decided by the row policies of ludy_meetings.meeting_label (user context only; the recorder and the readers read; the recorder adds and removes; nobody edits), and these commands check it again.
// A label goes with its meeting because the row cascades. At most five labels a meeting, counted under a transaction advisory lock keyed on the org and meeting (`label:<org id>:<meeting id>`; not a lock on the meeting row, and the comment of 20270326270000, an applied file, says "a lock on the meeting" loosely), and the same label twice (whatever the case) is one label. An audit row carries the
// meeting id and the label id, never the text.
import {
  MEETING_LABELS_MAX,
  cleanLabelText,
  labelKey,
  labelProblem,
  zLabelAdd,
  zLabelAdded,
  zLabelRemove,
  zLabelRemoved,
  zMeetingLabels,
  zMeetingLabelsInUse,
  zMeetingLabelsInUseInput,
  zMeetingRef,
  type LabelAdded,
  type LabelRemoved,
  type MeetingLabels,
  type MeetingLabelsInUse,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const ERROR_CAUSE_MAX_DEPTH = 8;

const PROBLEM_TEXT = {
  empty: 'A label needs some text',
  too_long: 'A label is at most 40 characters',
  control: 'A label is one line of plain text',
  address: 'A label is not a place for an e-mail address',
  digits: 'A label is not a place for a phone number or an ID',
} as const;

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

function isForeignKeyViolationError(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth <= ERROR_CAUSE_MAX_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (visited.has(current)) return false;
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23503') return true;
    current = candidate.cause;
  }
  return false;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

/** Org- and meeting-scoped transaction advisory lock key for label mutations. */
function meetingLabelLockKey(orgId: string, meetingId: string): string {
  return `label:${orgId.trim().toLowerCase()}:${meetingId.trim().toLowerCase()}`;
}

async function lockMeetingLabels(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${meetingLabelLockKey(orgId, meetingId)}, 0))`.execute(trx);
}

// Loads meeting metadata under caller RLS without acquiring row locks, failing closed with 404 MEETING_NOT_FOUND
// when unreadable, deleted, or past its text retention date relative to `now`.
async function openMeetingAt(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<{ id: string; recorder_user_id: string }> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

function clampNonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function clampOrder(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return Number.MAX_SAFE_INTEGER;
  if (n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function compareLabelsText(a: string, b: string): number {
  return a.localeCompare(b, 'vi') || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Folds SQL label-usage rows case-insensitively with labelKey(), clamping non-finite or negative counts/orders
 * and sorting deterministically by count descending, earliest appearance ascending, and label text ascending.
 */
export function aggregateLabelsInUse(
  rows: ReadonlyArray<{ label: string; uses: number; first_ord: number }>,
  limit: number,
): Array<{ label: string; count: number }> {
  const byKey = new Map<string, { label: string; count: number; firstOrd: number }>();
  for (const r of rows) {
    const uses = clampNonNegativeInt(r.uses);
    if (uses <= 0) continue;
    const firstOrd = clampOrder(r.first_ord);
    const key = labelKey(r.label);
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, { label: r.label, count: uses, firstOrd });
    } else {
      seen.count = Math.min(Number.MAX_SAFE_INTEGER, seen.count + uses);
      if (firstOrd < seen.firstOrd || (firstOrd === seen.firstOrd && compareLabelsText(r.label, seen.label) < 0)) {
        seen.firstOrd = firstOrd;
        seen.label = r.label;
      }
    }
  }
  const maxItems = clampNonNegativeInt(limit);
  return [...byKey.values()]
    .sort((a, b) => b.count - a.count || a.firstOrd - b.firstOrd || compareLabelsText(a.label, b.label))
    .slice(0, maxItems)
    .map(({ label, count }) => ({ label, count }));
}

// A label is the recorder's own text whatever it came from (#5925): a pick of Vy's suggestions or one typed by hand. It claims no provenance (the row names who made it, never an AI mark), the suggestions are
// never stored, and it is checked for what a label may hold (labelProblem) rather than against a source key, so a suggestion that went out of date in a tab is the recorder's to take or leave.
export const labelAdd = defineCommand({
  name: 'meetings.label.add',
  input: zLabelAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LabelAdded> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // Deliberately acquire the short transaction-scoped org+meeting advisory lock before reading meeting state or labels
    // so concurrent expiry, delete, add, and remove calls serialize cleanly and fail closed.
    await lockMeetingLabels(ctx.trx, ctx.orgId, input.meetingId);
    // 404 when the caller cannot read the meeting or its text period has ended; only the recorder labels it.
    const meeting = await openMeetingAt(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the recorder can label a meeting');
    const problem = labelProblem(input.label);
    if (problem !== null) throw new DomainError('MEETING_LABEL_INVALID', 422, PROBLEM_TEXT[problem]);
    const label = cleanLabelText(input.label);
    const have = await ctx.trx
      .selectFrom('ludy_meetings.meeting_label')
      .select(['id', 'label'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MEETING_LABELS_MAX + 1)
      .execute();
    const targetKey = labelKey(label);
    const again = have.find((r) => labelKey(r.label) === targetKey);
    if (again) return zLabelAdded.parse({ meetingId: input.meetingId, labelId: again.id, label: again.label, created: false });
    if (have.length >= MEETING_LABELS_MAX) throw new DomainError('MEETING_LABEL_LIMIT', 422, `A meeting can have at most ${MEETING_LABELS_MAX} labels`);
    // The unique index on the lower-cased text is the last word on "the same label": a spelling the code's comparison misses (a rare case fold) still lands on it, and is answered as "already there", not as a failure.
    let row: { id: string } | undefined;
    try {
      row = await ctx.trx
        .insertInto('ludy_meetings.meeting_label')
        .values({ org_id: ctx.orgId, meeting_id: input.meetingId, label, created_by: userId })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
    } catch (error) {
      // A concurrent meeting delete outside the label advisory lock (e.g. retention purge) triggers FK 23503: fail closed as 404.
      if (isForeignKeyViolationError(error)) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
      throw error;
    }
    if (!row) {
      let existing = await ctx.trx
        .selectFrom('ludy_meetings.meeting_label')
        .select(['id', 'label'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where(sql<boolean>`pg_catalog.lower(label) = pg_catalog.lower(${label})`)
        .orderBy('created_at')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        const refreshed = await ctx.trx
          .selectFrom('ludy_meetings.meeting_label')
          .select(['id', 'label'])
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .orderBy('created_at')
          .orderBy('id')
          .limit(MEETING_LABELS_MAX + 1)
          .execute();
        existing = refreshed.find((r) => labelKey(r.label) === targetKey);
      }
      if (!existing) throw new DomainError('MEETING_LABEL_INVALID', 422, 'This text cannot be used as a label');
      return zLabelAdded.parse({ meetingId: input.meetingId, labelId: existing.id, label: existing.label, created: false });
    }
    ctx.audit({ meetingId: input.meetingId, labelId: row.id, created: true });
    return zLabelAdded.parse({ meetingId: input.meetingId, labelId: row.id, label, created: true });
  },
});

export const labelRemove = defineCommand({
  name: 'meetings.label.remove',
  input: zLabelRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LabelRemoved> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // Deliberately acquire the same short transaction-scoped org+meeting advisory lock as labelAdd before reading state.
    await lockMeetingLabels(ctx.trx, ctx.orgId, input.meetingId);
    const meeting = await openMeetingAt(ctx.trx, ctx.orgId, input.meetingId, now);
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting_label')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('id', '=', input.labelId)
      .executeTakeFirst();
    // A label the caller cannot read is a label that is not there, whatever its id.
    if (!row) throw new DomainError('MEETING_LABEL_NOT_FOUND', 404, 'Label not found');
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the recorder can take a label off a meeting');
    const deleted = await ctx.trx
      .deleteFrom('ludy_meetings.meeting_label')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('id', '=', row.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) throw new DomainError('MEETING_LABEL_NOT_FOUND', 404, 'Label not found');
    ctx.audit({ meetingId: input.meetingId, labelId: deleted.id });
    return zLabelRemoved.parse({ meetingId: input.meetingId, labelId: deleted.id });
  },
});

// The labels of the meeting the caller may read (the table's row policy decides), in the order they were added. Not a sensitive read: a label is a short plain text that carries no transcript.
export const labelList = defineQuery({
  name: 'meetings.label.list',
  input: zMeetingRef,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingLabels> => {
    userOf(ctx.actor);
    await openMeetingAt(ctx.trx, ctx.orgId, input.meetingId, clockNow(ctx));
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_label')
      .select(['id', 'label'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MEETING_LABELS_MAX)
      .execute();
    return zMeetingLabels.parse({ meetingId: input.meetingId, labels: rows });
  },
});

// The labels of the given meetings, by meeting id, in the order they were added (#4966): one read for a page of meetings, so the meetings list answers with each row's labels and no read per meeting. Under
// the caller's own row security (the recorder and the readers of a meeting read its labels), so a meeting the caller cannot read has none here. At most five a meeting (the table's rule, checked on add).
export async function labelsOfMeetings(trx: QueryContext['trx'], orgId: string, meetingIds: readonly string[]): Promise<Map<string, string[]>> {
  const byMeeting = new Map<string, string[]>();
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of meetingIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (id === '') continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueIds.push(id);
  }
  if (uniqueIds.length === 0) return byMeeting;
  // Cap both per meeting (so one over-limit meeting can never starve another in UUID order) and globally.
  const { rows } = await sql<{ meeting_id: string; label: string }>`
    SELECT meeting_id, label
    FROM (
      SELECT
        meeting_id,
        label,
        created_at,
        id,
        pg_catalog.row_number() OVER (PARTITION BY meeting_id ORDER BY created_at ASC, id ASC) AS rn
      FROM ludy_meetings.meeting_label
      WHERE org_id = ${orgId}::uuid
        AND meeting_id = ANY(${uniqueIds}::uuid[])
    ) ranked
    WHERE rn <= ${MEETING_LABELS_MAX}::int
    ORDER BY meeting_id ASC, created_at ASC, id ASC
    LIMIT ${uniqueIds.length * MEETING_LABELS_MAX}::int`.execute(trx);
  for (const r of rows) {
    const list = byMeeting.get(r.meeting_id);
    if (list) list.push(r.label);
    else byMeeting.set(r.meeting_id, [r.label]);
  }
  return byMeeting;
}

// Most recent readable non-expired meetings scanned when collecting labels in use (matches the former meeting.list(200) window; #5039).
const LABEL_IN_USE_MEETINGS_MAX = 200;

// Distinct labels in use on the most recent non-expired meetings the caller can read, most used first (#5039):
// one grouped read under the caller's own row security (meeting and meeting_label RLS) instead of listing 200 full meeting rows.
export const labelInUse = defineQuery({
  name: 'meetings.label.in_use',
  input: zMeetingLabelsInUseInput,
  access: ROLES,
  handler: async (ctx, input): Promise<MeetingLabelsInUse> => {
    userOf(ctx.actor);
    const today = vnDay(clockNow(ctx));
    const { rows } = await sql<{ label: string; uses: number; first_ord: number }>`
      WITH recent AS (
        SELECT
          m.id,
          pg_catalog.row_number() OVER (ORDER BY COALESCE(m.started_at, m.created_at) DESC, m.id DESC) AS meeting_ord
        FROM ludy_meetings.meeting m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
        ORDER BY COALESCE(m.started_at, m.created_at) DESC, m.id DESC
        LIMIT ${LABEL_IN_USE_MEETINGS_MAX}::int
      ),
      seen AS (
        SELECT
          l.label,
          pg_catalog.row_number() OVER (ORDER BY r.meeting_ord ASC, l.created_at ASC, l.id ASC) AS first_ord
        FROM recent r
        INNER JOIN ludy_meetings.meeting_label l
          ON l.org_id = ${ctx.orgId}::uuid AND l.meeting_id = r.id
      )
      SELECT
        s.label,
        pg_catalog.count(*)::int AS uses,
        pg_catalog.min(s.first_ord)::int AS first_ord
      FROM seen s
      GROUP BY s.label
      ORDER BY uses DESC, first_ord ASC, s.label ASC`.execute(ctx.trx);
    // Fold case variants in JS with labelKey() so every PostgreSQL locale (C, C.UTF-8, en_US, tr_TR) groups identically
    // to labelsInUse(), keeping the earliest-seen spelling and appearance order.
    const labels = aggregateLabelsInUse(rows, input.limit);
    return zMeetingLabelsInUse.parse({ labels });
  },
});

export const labelsCommands = [labelAdd, labelRemove];
export const labelsQueries = [labelList, labelInUse];
