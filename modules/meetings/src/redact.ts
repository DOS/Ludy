// SPDX-License-Identifier: AGPL-3.0-only
// Code-assisted draft redaction (#4001, ADR-0047): deterministic detection across all draft publish surfaces;
// typed non-value marks; no undo store; recorder-only; drops private Vy results and draft translations and blanks the live preview so redacted text cannot return.
import { sql } from 'kysely';
import {
  MEETING_LABEL_LENGTH_MAX,
  NOTES_BODY_MAX,
  REDACTION_CANDIDATES_MAX,
  REDACTION_MARK_BY_KIND,
  REDACTION_TASK_LINKS_MAX,
  type ItemFlag,
  type RedactionCandidate,
  type RedactionCountsByKind,
  type RedactionKind,
  type RedactionSelection,
  type RedactionSurface,
  type TranscriptRedactCandidates,
  type TranscriptRedacted,
  zMeetingRef,
  zTranscriptRedact,
  zTranscriptRedactCandidates,
  zTranscriptRedacted,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { countUnsentFollowupMails, dropFollowupPayloads, lockDyBundleMeeting, lockFollowup } from './followup-erase.ts';
import { composedLabel } from './label-compose.ts';
import { flagsAfterEdit } from './results.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];
export type DropDraftTranslationsFn = (trx: CommandContext['trx'], orgId: string, meetingId: string, memberUserId: string) => Promise<number>;

const MAX_LENGTH_BY_SURFACE: Readonly<Record<RedactionSurface, number>> = {
  'transcript_segment.text': 4000,
  'transcript_segment.speaker_label': 80,
  'meeting_result.summary': 8000,
  'meeting_result.decision': 500,
  'action_item.title': 300,
  'action_item.who_drafted': 200,
  'action_item.when_drafted': 200,
  'meeting_chapter.title': 80,
  'meeting.title': 200,
  'meeting.place': 200,
  // The notes box's own limit (the table holds 8000), so a redacted note never ends up longer than the recorder can save again.
  'meeting_note.body': NOTES_BODY_MAX,
  // A label's own limit (code points, as the database counts them): a redacted label that would not fit is refused whole, like any other field.
  'meeting_label.label': MEETING_LABEL_LENGTH_MAX,
};

// The live preview lines written back by one statement: a long meeting holds thousands of them.
export const LIVE_LINE_REWRITE_BATCH = 500;

// The contract takes a uuid in any case, the database answers it in lower case: one form for every key, comparison and lock below (#11414).
const canonicalId = (id: string): string => id.toLowerCase();

interface LockedMeeting {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  title: string;
  place: string | null;
  version: string;
}

interface LockedSegment {
  id: string;
  stage: string;
  text: string;
  speaker_label: string;
  version: string;
}

interface LockedResult {
  id: string;
  stage: string;
  summary: string;
  decisions: unknown;
  version: string;
}

interface LockedActionItem {
  id: string;
  stage: string;
  status: string;
  task_id: string | null;
  title: string;
  who_drafted: string;
  when_drafted: string;
  flags: unknown;
  version: string;
}

interface LockedChapter {
  id: string;
  stage: string;
  title: string;
  version: string;
}

interface LockedNote {
  id: string;
  body: string;
  version: string;
}

interface TakenLabel {
  id: string;
  label: string;
  version: string;
  // The creation time as the database writes it, microseconds and all, so the label comes back at the same place in the list.
  created_at: string;
}

async function meetingHasPublished(trx: Trx, orgId: string, meetingId: string): Promise<boolean> {
  const { rows } = await sql<{ published: boolean }>`
    SELECT (
      EXISTS (SELECT 1 FROM ludy_meetings.transcript_segment s WHERE s.org_id = ${orgId}::uuid AND s.meeting_id = ${meetingId}::uuid AND s.stage = 'published')
      OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_result r WHERE r.org_id = ${orgId}::uuid AND r.meeting_id = ${meetingId}::uuid AND r.stage = 'published')
      OR EXISTS (SELECT 1 FROM ludy_meetings.action_item i WHERE i.org_id = ${orgId}::uuid AND i.meeting_id = ${meetingId}::uuid AND i.stage = 'published')
      OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_chapter c WHERE c.org_id = ${orgId}::uuid AND c.meeting_id = ${meetingId}::uuid AND c.stage = 'published')
    ) AS published`.execute(trx);
  return rows[0]?.published ?? false;
}

async function findExistingStages(
  trx: Trx,
  orgId: string,
  meetingId: string,
  segIds: readonly string[],
  resIds: readonly string[],
  itemIds: readonly string[],
  chapIds: readonly string[],
): Promise<{
  segStage: Map<string, string>;
  resStage: Map<string, string>;
  itemState: Map<string, { stage: string; status: string }>;
  chapStage: Map<string, string>;
}> {
  // Plain SELECT uses SELECT RLS (recorder sees published and accepted rows too, unlike FOR NO KEY UPDATE which applies UPDATE RLS).
  const [segs, res, items, chaps] = await Promise.all([
    segIds.length > 0
      ? sql<{ id: string; stage: string }>`
          SELECT id, stage FROM ludy_meetings.transcript_segment
          WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(segIds)}::uuid[])`.execute(trx)
      : Promise.resolve({ rows: [] }),
    resIds.length > 0
      ? sql<{ id: string; stage: string }>`
          SELECT id, stage FROM ludy_meetings.meeting_result
          WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(resIds)}::uuid[])`.execute(trx)
      : Promise.resolve({ rows: [] }),
    itemIds.length > 0
      ? sql<{ id: string; stage: string; status: string }>`
          SELECT id, stage, status FROM ludy_meetings.action_item
          WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(itemIds)}::uuid[])`.execute(trx)
      : Promise.resolve({ rows: [] }),
    chapIds.length > 0
      ? sql<{ id: string; stage: string }>`
          SELECT id, stage FROM ludy_meetings.meeting_chapter
          WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(chapIds)}::uuid[])`.execute(trx)
      : Promise.resolve({ rows: [] }),
  ]);
  return {
    segStage: new Map(segs.rows.map((r) => [r.id, r.stage])),
    resStage: new Map(res.rows.map((r) => [r.id, r.stage])),
    itemState: new Map(items.rows.map((r) => [r.id, { stage: r.stage, status: r.status }])),
    chapStage: new Map(chaps.rows.map((r) => [r.id, r.stage])),
  };
}

async function lockSegments(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, LockedSegment>> {
  if (ids.length === 0) return new Map();
  const { rows } = await sql<LockedSegment>`
    SELECT id, stage, text, speaker_label,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.transcript_segment
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    ORDER BY id
    FOR NO KEY UPDATE`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

async function lockResults(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, LockedResult>> {
  if (ids.length === 0) return new Map();
  const { rows } = await sql<LockedResult>`
    SELECT id, stage, summary, decisions,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.meeting_result
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    ORDER BY id
    FOR NO KEY UPDATE`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

async function lockActionItems(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, LockedActionItem>> {
  if (ids.length === 0) return new Map();
  // Suggested draft items: the lock of the table's own policy (the update policy shows the recorder those rows only).
  const { rows } = await sql<LockedActionItem>`
    SELECT id, stage, status, task_id, title, who_drafted, when_drafted, flags,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.action_item
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    ORDER BY id
    FOR NO KEY UPDATE`.execute(trx);
  const locked = new Map(rows.map((r) => [r.id, r]));
  // Accepted draft items (#6071): the update policy hides them from the tenant role, so the lock is a definer (recorder only, accepted draft items only, ids and stamps back, no text); the text is then
  // read with the recorder's own SELECT, which the policy allows, under that lock. An id that is none of these is not found, and the caller refuses it as stale.
  const rest = ids.filter((id) => !locked.has(id));
  if (rest.length === 0) return locked;
  const taken = await sql<{ item_id: string }>`
    SELECT item_id FROM ludy_meetings.action_item_redact_lock(${meetingId}::uuid, ${sql.val(rest)}::uuid[])`.execute(trx);
  const takenIds = taken.rows.map((r) => r.item_id);
  if (takenIds.length === 0) return locked;
  const accepted = await sql<LockedActionItem>`
    SELECT id, stage, status, task_id, title, who_drafted, when_drafted, flags,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.action_item
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(takenIds)}::uuid[])
    ORDER BY id`.execute(trx);
  for (const r of accepted.rows) locked.set(r.id, r);
  return locked;
}

async function lockChapters(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, LockedChapter>> {
  if (ids.length === 0) return new Map();
  const { rows } = await sql<LockedChapter>`
    SELECT id, stage, title,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.meeting_chapter
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    ORDER BY id
    FOR NO KEY UPDATE`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

// The recorder's rough notes (one row a meeting). The UPDATE policy of the table lets only the recorder lock it, which is who redacts. Locked last, after the draft rows, and the meeting row is held before it
// (as notes.save takes it), so a save of the notes waits for the redaction or reads the redacted text.
async function lockNotes(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, LockedNote>> {
  if (ids.length === 0) return new Map();
  const { rows } = await sql<LockedNote>`
    SELECT id, body,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.meeting_note
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    ORDER BY id
    FOR NO KEY UPDATE`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

// The meeting's labels named by a redaction. A label is never edited (the table gives the tenant role no UPDATE, hence no row lock either), so a selection is a label by its id and the stamp of its creation
// (`version`); the rows are taken out with DELETE ... RETURNING, which locks and reads them in one statement, and the redacted text is put back below in the same transaction, with the creation time it had, so a
// refusal anywhere rolls the whole redaction back and the labels stay as they were. Only the recorder deletes a label (the table's policy), which is who redacts.
async function takeLabels(trx: Trx, orgId: string, meetingId: string, ids: readonly string[]): Promise<Map<string, TakenLabel>> {
  if (ids.length === 0) return new Map();
  const { rows } = await sql<TakenLabel>`
    DELETE FROM ludy_meetings.meeting_label
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
    RETURNING id, label, created_at::text AS created_at,
              pg_catalog.to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version`.execute(trx);
  return new Map(rows.map((r) => [r.id, r]));
}

const staleError = () => new DomainError('REDACTION_STALE', 409, 'This draft changed since you reviewed it; reload and review again');
const publishedError = () => new DomainError('REDACTION_PUBLISHED_IMMUTABLE', 409, 'Published meeting text cannot be redacted');
const mismatchError = () => new DomainError('REDACTION_SPAN_MISMATCH', 422, 'Selected item no longer matches detected personal data');
// The marks are longer than most of what they replace (#4540): a field close to its cap can grow past it. The command refuses it, whole (nothing is written), instead of cutting the end of the user's text.
const tooLongError = () => new DomainError('REDACTION_TOO_LONG', 422, 'The text would be longer than this field allows once the marks are in; shorten the text first');

const meetingNotFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const notRecorderError = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can redact draft meeting text');

// Holds the meeting row and checks again, on the row as it is under the lock, what was checked before the wait: the text period (404) and the recorder (403) (#11414). The update policy shows the row to its
// recorder alone, so no row means the meeting is gone or its recorder changed: the plain read tells the two apart.
async function lockMeetingForRedaction(trx: Trx, orgId: string, meetingId: string, userId: string, now: Date): Promise<LockedMeeting> {
  const { rows } = await sql<LockedMeeting>`
    SELECT id, recorder_user_id, text_retention_date::text AS text_day, title, place,
           pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM ludy_meetings.meeting
    WHERE org_id = ${orgId}::uuid AND id = ${meetingId}::uuid
    FOR NO KEY UPDATE`.execute(trx);
  const held = rows[0];
  if (!held) {
    const readable = await openMeeting(trx, orgId, meetingId, now);
    if (readable.recorder_user_id !== userId) throw notRecorderError();
    throw meetingNotFound();
  }
  if (held.text_day !== null && dayText(held.text_day) <= vnDay(now)) throw meetingNotFound();
  if (held.recorder_user_id !== userId) throw notRecorderError();
  return held;
}

interface FieldRedactionTask {
  key: string;
  text: string;
  maxLen: number;
  selections: ReadonlyArray<RedactionSelection>;
}

async function redactFieldsBatch(trx: Trx, tasks: ReadonlyArray<FieldRedactionTask>): Promise<Map<string, string>> {
  if (tasks.length === 0) return new Map();
  const payload = tasks.map((task, idx) => ({
    idx,
    text: task.text,
    max_len: task.maxLen,
    starts: task.selections.map((s) => s.startPos),
    kinds: task.selections.map((s) => s.kind),
    marks: task.selections.map((s) => REDACTION_MARK_BY_KIND[s.kind]),
  }));
  const { rows } = await sql<{ idx: number; has_mismatch: boolean; redacted: string | null; too_long: boolean }>`
    WITH req AS (
      SELECT
        r.idx,
        r.text,
        r.max_len,
        (SELECT pg_catalog.array_agg(e.val::integer ORDER BY e.ord)
         FROM pg_catalog.jsonb_array_elements_text(r.starts) WITH ORDINALITY AS e(val, ord)) AS starts,
        (SELECT pg_catalog.array_agg(e.val ORDER BY e.ord)
         FROM pg_catalog.jsonb_array_elements_text(r.kinds) WITH ORDINALITY AS e(val, ord)) AS kinds,
        (SELECT pg_catalog.array_agg(e.val ORDER BY e.ord)
         FROM pg_catalog.jsonb_array_elements_text(r.marks) WITH ORDINALITY AS e(val, ord)) AS marks
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS r(
        idx integer,
        text text,
        max_len integer,
        starts jsonb,
        kinds jsonb,
        marks jsonb
      )
    ),
    detected AS MATERIALIZED (
      SELECT req.idx, d.start_pos, d.kind
      FROM req
      CROSS JOIN LATERAL ludy_kernel.text_detect(req.text) AS d
    ),
    checked AS (
      SELECT
        req.idx,
        req.text,
        req.max_len,
        req.starts,
        req.kinds,
        req.marks,
        EXISTS (
          SELECT 1
          FROM ROWS FROM (pg_catalog.unnest(req.starts), pg_catalog.unnest(req.kinds)) AS sel(start_pos, kind)
          WHERE NOT EXISTS (
            SELECT 1
            FROM detected d
            WHERE d.idx = req.idx AND d.start_pos = sel.start_pos AND d.kind = sel.kind
          )
        ) AS has_mismatch
      FROM req
    ),
    done AS (
      SELECT
        idx,
        has_mismatch,
        max_len,
        CASE
          WHEN has_mismatch THEN NULL::text
          ELSE ludy_kernel.text_redact_spans(text, starts, kinds, marks)
        END AS redacted
      FROM checked
    )
    SELECT
      idx,
      has_mismatch,
      redacted,
      COALESCE(pg_catalog.length(redacted) > max_len, false) AS too_long
    FROM done
    ORDER BY idx`.execute(trx);

  if (rows.length !== tasks.length) throw mismatchError();
  const redactedByKey = new Map<string, string>();
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]!;
    const row = rows[i]!;
    const redacted = row.redacted;
    if (row.idx !== i) throw mismatchError();
    // A selection the server does not detect any more is a mismatch whatever the length; only a matching one that would not fit is "too long".
    if (!row.has_mismatch && row.too_long) throw tooLongError();
    if (row.has_mismatch || redacted === null || redacted === undefined || redacted === task.text || redacted.length === 0) {
      throw mismatchError();
    }
    redactedByKey.set(task.key, redacted);
  }
  return redactedByKey;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

function decisionStrings(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every((d): d is string => typeof d === 'string')) return null;
  return [...raw];
}

// Scans all draft publish surfaces of one meeting for structured personal values using deterministic SQL detection.
export const transcriptRedactCandidates = defineQuery({
  name: 'meetings.transcript.redact_candidates',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: canonicalId(input.meetingId) }),
  handler: async (ctx, rawInput): Promise<TranscriptRedactCandidates> => {
    const input = { ...rawInput, meetingId: canonicalId(rawInput.meetingId) };
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, clockNow(ctx));
    if (meeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can review redaction candidates');
    }
    const titleEditable = !(await meetingHasPublished(ctx.trx, ctx.orgId, input.meetingId));
    const { rows } = await sql<{
      surface: RedactionSurface;
      target_id: string;
      decision_index: number | null;
      kind: RedactionKind;
      start_pos: number;
      end_pos: number;
      match_text: string;
      version: string;
      start_seconds: number | null;
    }>`
      WITH raw_hits AS (
        SELECT
          0 AS surface_order,
          0::double precision AS order_num,
          m.created_at AS order_at,
          m.id AS order_id,
          0 AS sub_order,
          'meeting.title'::text AS surface,
          m.id AS target_id,
          NULL::integer AS decision_index,
          d.kind,
          d.start_pos,
          d.end_pos,
          d.match_text,
          pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version,
          NULL::double precision AS start_seconds
        FROM ludy_meetings.meeting m
        CROSS JOIN LATERAL ludy_kernel.text_detect(m.title) d
        WHERE ${titleEditable}::boolean AND m.org_id = ${ctx.orgId}::uuid AND m.id = ${input.meetingId}::uuid

        UNION ALL

        SELECT
          1, s.start_seconds::double precision, s.created_at, s.id, 0,
          'transcript_segment.text', s.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          s.start_seconds::double precision
        FROM ludy_meetings.transcript_segment s
        CROSS JOIN LATERAL ludy_kernel.text_detect(s.text) d
        WHERE s.org_id = ${ctx.orgId}::uuid AND s.meeting_id = ${input.meetingId}::uuid AND s.stage = 'draft'

        UNION ALL

        SELECT
          2, s.start_seconds::double precision, s.created_at, s.id, 0,
          'transcript_segment.speaker_label', s.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          s.start_seconds::double precision
        FROM ludy_meetings.transcript_segment s
        CROSS JOIN LATERAL ludy_kernel.text_detect(s.speaker_label) d
        WHERE s.org_id = ${ctx.orgId}::uuid AND s.meeting_id = ${input.meetingId}::uuid AND s.stage = 'draft'

        UNION ALL

        SELECT
          3, 0::double precision, r.created_at, r.id, 0,
          'meeting_result.summary', r.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          NULL::double precision
        FROM ludy_meetings.meeting_result r
        CROSS JOIN LATERAL ludy_kernel.text_detect(r.summary) d
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.meeting_id = ${input.meetingId}::uuid AND r.stage = 'draft'

        UNION ALL

        SELECT
          4, (dec.ord - 1)::double precision, r.created_at, r.id, (dec.ord - 1)::integer,
          'meeting_result.decision', r.id, (dec.ord - 1)::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          NULL::double precision
        FROM ludy_meetings.meeting_result r
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE WHEN pg_catalog.jsonb_typeof(r.decisions) = 'array' THEN r.decisions ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS dec(v, ord)
        CROSS JOIN LATERAL ludy_kernel.text_detect(dec.v #>> '{}') d
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.meeting_id = ${input.meetingId}::uuid AND r.stage = 'draft'
          AND pg_catalog.jsonb_typeof(dec.v) = 'string'

        UNION ALL

        SELECT
          5, COALESCE(i.transcript_seconds, 2147483647)::double precision, i.created_at, i.id, 0,
          'action_item.title', i.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(i.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          i.transcript_seconds::double precision
        FROM ludy_meetings.action_item i
        CROSS JOIN LATERAL ludy_kernel.text_detect(i.title) d
        WHERE i.org_id = ${ctx.orgId}::uuid AND i.meeting_id = ${input.meetingId}::uuid AND i.stage = 'draft'

        UNION ALL

        SELECT
          6, COALESCE(i.transcript_seconds, 2147483647)::double precision, i.created_at, i.id, 0,
          'action_item.who_drafted', i.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(i.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          i.transcript_seconds::double precision
        FROM ludy_meetings.action_item i
        CROSS JOIN LATERAL ludy_kernel.text_detect(i.who_drafted) d
        WHERE i.org_id = ${ctx.orgId}::uuid AND i.meeting_id = ${input.meetingId}::uuid AND i.stage = 'draft'

        UNION ALL

        SELECT
          7, COALESCE(i.transcript_seconds, 2147483647)::double precision, i.created_at, i.id, 0,
          'action_item.when_drafted', i.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(i.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          i.transcript_seconds::double precision
        FROM ludy_meetings.action_item i
        CROSS JOIN LATERAL ludy_kernel.text_detect(i.when_drafted) d
        WHERE i.org_id = ${ctx.orgId}::uuid AND i.meeting_id = ${input.meetingId}::uuid AND i.stage = 'draft'

        UNION ALL

        SELECT
          8, c.position::double precision, c.created_at, c.id, 0,
          'meeting_chapter.title', c.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          c.start_seconds::double precision
        FROM ludy_meetings.meeting_chapter c
        CROSS JOIN LATERAL ludy_kernel.text_detect(c.title) d
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.meeting_id = ${input.meetingId}::uuid AND c.stage = 'draft'

        UNION ALL

        -- The place (#6039): a line the recorder types and may change at any time, so, unlike the title, it is not held back once something is published.
        SELECT
          9, 0::double precision, m.created_at, m.id, 0,
          'meeting.place', m.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          NULL::double precision
        FROM ludy_meetings.meeting m
        CROSS JOIN LATERAL ludy_kernel.text_detect(m.place) d
        WHERE m.place IS NOT NULL AND m.org_id = ${ctx.orgId}::uuid AND m.id = ${input.meetingId}::uuid

        UNION ALL

        -- The recorder's rough notes (#6039), read under the table's own policy (the recorder alone): the text a new minutes-from-notes run builds from.
        SELECT
          10, 0::double precision, n.created_at, n.id, 0,
          'meeting_note.body', n.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(n.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          NULL::double precision
        FROM ludy_meetings.meeting_note n
        CROSS JOIN LATERAL ludy_kernel.text_detect(n.body) d
        WHERE n.org_id = ${ctx.orgId}::uuid AND n.meeting_id = ${input.meetingId}::uuid

        UNION ALL

        -- The labels (#6039): read by every reader of the meeting. A label saved before the digit rule was tightened can hold a number the scan finds.
        SELECT
          11, 0::double precision, l.created_at, l.id, 0,
          'meeting_label.label', l.id, NULL::integer,
          d.kind, d.start_pos, d.end_pos, d.match_text,
          pg_catalog.to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          NULL::double precision
        FROM ludy_meetings.meeting_label l
        CROSS JOIN LATERAL ludy_kernel.text_detect(l.label) d
        WHERE l.org_id = ${ctx.orgId}::uuid AND l.meeting_id = ${input.meetingId}::uuid
      )
      SELECT surface, target_id, decision_index, kind, start_pos, end_pos, match_text, version, start_seconds
      FROM raw_hits
      ORDER BY surface_order, order_num, order_at, order_id, sub_order, start_pos
      LIMIT ${REDACTION_CANDIDATES_MAX + 1}`.execute(ctx.trx);

    const truncated = rows.length > REDACTION_CANDIDATES_MAX;
    const candidates: RedactionCandidate[] = rows.slice(0, REDACTION_CANDIDATES_MAX).map((r) => ({
      surface: r.surface,
      targetId: r.target_id,
      decisionIndex: r.decision_index,
      kind: r.kind,
      startPos: r.start_pos,
      endPos: r.end_pos,
      matchText: r.match_text,
      mark: REDACTION_MARK_BY_KIND[r.kind],
      version: r.version,
      startSeconds: r.start_seconds,
    }));
    return zTranscriptRedactCandidates.parse({ meetingId: input.meetingId, titleEditable, candidates, truncated });
  },
});

// Blanks the text of the meeting's live preview lines: each line that holds text is deleted and written again with the same seq, start, end, run and creation time and no text (a silent piece), in the
// caller's transaction, so the taint's source, the 30-day expiry clock and the "already copied" check by run all stay as they were. One DELETE ... RETURNING takes the lines and reads them, so a line added
// meanwhile is never deleted without being written back, and the creation time travels as the database's own text, microseconds and all (#11414). Returns how many lines held text. Only the recorder
// reaches it (redaction is recorder-only, and the table's row security lets only the recorder read, write and delete a line).
async function clearLiveLines(trx: Trx, orgId: string, meetingId: string): Promise<number> {
  const { rows } = await sql<{ seq: number; start_seconds: number; end_seconds: number; source_run_id: string | null; created_at: string }>`
    DELETE FROM ludy_meetings.live_line
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND text <> ''
    RETURNING seq, start_seconds, end_seconds, source_run_id, created_at::text AS created_at`.execute(trx);
  const lines = [...rows].sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < lines.length; i += LIVE_LINE_REWRITE_BATCH) {
    const batch = lines.slice(i, i + LIVE_LINE_REWRITE_BATCH);
    const seqs = batch.map((r) => r.seq);
    const starts = batch.map((r) => r.start_seconds);
    const ends = batch.map((r) => r.end_seconds);
    const runIds = batch.map((r) => r.source_run_id);
    const createdAts = batch.map((r) => r.created_at);
    await sql`
      INSERT INTO ludy_meetings.live_line (org_id, meeting_id, seq, start_seconds, end_seconds, text, source_run_id, created_at)
      SELECT ${orgId}::uuid, ${meetingId}::uuid, u.seq, u.start_seconds, u.end_seconds, '', u.source_run_id, u.created_at
      FROM ROWS FROM (
        pg_catalog.unnest(${sql.val(seqs)}::int[]),
        pg_catalog.unnest(${sql.val(starts)}::int[]),
        pg_catalog.unnest(${sql.val(ends)}::int[]),
        pg_catalog.unnest(${sql.val(runIds)}::uuid[]),
        pg_catalog.unnest(${sql.val(createdAts)}::timestamptz[])
      ) AS u(seq, start_seconds, end_seconds, source_run_id, created_at)`.execute(trx);
  }
  return lines.length;
}

// Builds the redaction commands, taking the delete-only draft-translation helper from translate.ts so this file stays isolated from that table.
export function createRedactCommands(dropDraftTranslations: DropDraftTranslationsFn) {
  const transcriptRedact = defineCommand({
  name: 'meetings.transcript.redact',
  input: zTranscriptRedact,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: canonicalId(input.meetingId) }),
  handler: async (ctx, rawInput): Promise<TranscriptRedacted> => {
    const input = {
      ...rawInput,
      meetingId: canonicalId(rawInput.meetingId),
      items: rawInput.items.map((item) => ({ ...item, targetId: canonicalId(item.targetId) })),
    };
    const now = clockNow(ctx);
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw notRecorderError();

    const seenKeys = new Set<string>();
    for (const item of input.items) {
      const key = `${item.surface}:${item.targetId}:${item.decisionIndex ?? ''}:${item.startPos}`;
      if (seenKeys.has(key)) throw new DomainError('REDACTION_DUPLICATE_SELECTION', 422, 'Duplicate redaction selection');
      seenKeys.add(key);
    }

    // The follow-up lock first (#5923), the order the meeting delete commands and the follow-up send take (that lock, then the meeting row), so a send running at the same moment either finishes first (its mail
    // is dropped below with the others) or waits and reads the redacted rows; no two of them can wait on each other.
    await lockFollowup(ctx, input.meetingId);
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
    // Lock meeting first, then child draft rows in personal_erase's order (meeting -> segments -> results -> action items -> chapters).
    const lockedMeeting = await lockMeetingForRedaction(ctx.trx, ctx.orgId, input.meetingId, userId, now);

    const idsFor = (surfaces: readonly RedactionSurface[]) =>
      [...new Set(input.items.filter((i) => surfaces.includes(i.surface)).map((i) => i.targetId))].sort();

    const segIds = idsFor(['transcript_segment.text', 'transcript_segment.speaker_label']);
    const resIds = idsFor(['meeting_result.summary', 'meeting_result.decision']);
    const itemIds = idsFor(['action_item.title', 'action_item.who_drafted', 'action_item.when_drafted']);
    const chapIds = idsFor(['meeting_chapter.title']);
    const noteIds = idsFor(['meeting_note.body']);
    const labelIds = idsFor(['meeting_label.label']);

    const { segStage, resStage, itemState, chapStage } = await findExistingStages(ctx.trx, ctx.orgId, input.meetingId, segIds, resIds, itemIds, chapIds);
    const hasPublished = await meetingHasPublished(ctx.trx, ctx.orgId, input.meetingId);

    for (const item of input.items) {
      if (item.surface === 'meeting.title') {
        if (item.targetId !== input.meetingId) throw staleError();
        if (hasPublished) throw publishedError();
      } else if (item.surface === 'meeting.place') {
        // Not a published surface: only the meeting itself can be named.
        if (item.targetId !== input.meetingId) throw staleError();
      } else if (item.surface === 'meeting_note.body' || item.surface === 'meeting_label.label') {
        // The row is read and held below; a note or a label that is not there any more is stale.
      } else if (item.surface === 'transcript_segment.text' || item.surface === 'transcript_segment.speaker_label') {
        const st = segStage.get(item.targetId);
        if (st && st !== 'draft') throw publishedError();
      } else if (item.surface === 'meeting_result.summary' || item.surface === 'meeting_result.decision') {
        const st = resStage.get(item.targetId);
        if (st && st !== 'draft') throw publishedError();
      } else if (item.surface === 'action_item.title' || item.surface === 'action_item.who_drafted' || item.surface === 'action_item.when_drafted') {
        const st = itemState.get(item.targetId);
        // An accepted draft item is scanned like any other draft item (#6071): the follow-up mail and the draft translations read it. Only a published item is immutable.
        if (st && st.stage !== 'draft') throw publishedError();
      } else {
        const st = chapStage.get(item.targetId);
        if (st && st !== 'draft') throw publishedError();
      }
    }

    const segMap = await lockSegments(ctx.trx, ctx.orgId, input.meetingId, segIds);
    const resMap = await lockResults(ctx.trx, ctx.orgId, input.meetingId, resIds);
    const itemMap = await lockActionItems(ctx.trx, ctx.orgId, input.meetingId, itemIds);
    const chapMap = await lockChapters(ctx.trx, ctx.orgId, input.meetingId, chapIds);
    const noteMap = await lockNotes(ctx.trx, ctx.orgId, input.meetingId, noteIds);
    const labelMap = await takeLabels(ctx.trx, ctx.orgId, input.meetingId, labelIds);

    for (const item of input.items) {
      if (item.surface === 'meeting.title') {
        if (item.targetId !== input.meetingId) throw staleError();
        if (hasPublished) throw publishedError();
        if (lockedMeeting.version !== item.version) throw staleError();
      } else if (item.surface === 'meeting.place') {
        if (item.targetId !== input.meetingId) throw staleError();
        if (lockedMeeting.place === null || lockedMeeting.version !== item.version) throw staleError();
      } else if (item.surface === 'meeting_note.body') {
        const row = noteMap.get(item.targetId);
        if (!row || row.version !== item.version) throw staleError();
      } else if (item.surface === 'meeting_label.label') {
        const row = labelMap.get(item.targetId);
        if (!row || row.version !== item.version) throw staleError();
      } else if (item.surface === 'transcript_segment.text' || item.surface === 'transcript_segment.speaker_label') {
        const row = segMap.get(item.targetId);
        if (!row) throw staleError();
        if (row.stage !== 'draft') throw publishedError();
        if (row.version !== item.version) throw staleError();
      } else if (item.surface === 'meeting_result.summary' || item.surface === 'meeting_result.decision') {
        const row = resMap.get(item.targetId);
        if (!row) throw staleError();
        if (row.stage !== 'draft') throw publishedError();
        if (row.version !== item.version) throw staleError();
        if (item.surface === 'meeting_result.decision') {
          const decisions = decisionStrings(row.decisions);
          if (!decisions || item.decisionIndex === null || item.decisionIndex < 0 || item.decisionIndex >= decisions.length) {
            throw staleError();
          }
        }
      } else if (item.surface === 'action_item.title' || item.surface === 'action_item.who_drafted' || item.surface === 'action_item.when_drafted') {
        const row = itemMap.get(item.targetId);
        if (!row) throw staleError();
        if (row.stage !== 'draft') throw publishedError();
        if (row.version !== item.version) throw staleError();
      } else {
        const row = chapMap.get(item.targetId);
        if (!row) throw staleError();
        if (row.stage !== 'draft') throw publishedError();
        if (row.version !== item.version) throw staleError();
      }
    }

    // Collect every target field and re-detect + compute redacted values in one batched SQL query before mutating any row.
    const fieldTasks: FieldRedactionTask[] = [];
    const titleSelections = input.items.filter((i) => i.surface === 'meeting.title');
    if (titleSelections.length > 0) {
      fieldTasks.push({
        key: 'meeting.title',
        text: lockedMeeting.title,
        maxLen: MAX_LENGTH_BY_SURFACE['meeting.title'],
        selections: titleSelections,
      });
    }

    const placeSelections = input.items.filter((i) => i.surface === 'meeting.place');
    if (placeSelections.length > 0) {
      fieldTasks.push({
        key: 'meeting.place',
        text: lockedMeeting.place as string,
        maxLen: MAX_LENGTH_BY_SURFACE['meeting.place'],
        selections: placeSelections,
      });
    }
    const noteGroups = groupBy(
      input.items.filter((i) => i.surface === 'meeting_note.body'),
      (i) => i.targetId,
    );
    for (const [noteId, list] of noteGroups) {
      fieldTasks.push({
        key: `note.body:${noteId}`,
        text: (noteMap.get(noteId) as LockedNote).body,
        maxLen: MAX_LENGTH_BY_SURFACE['meeting_note.body'],
        selections: list,
      });
    }
    const labelGroups = groupBy(
      input.items.filter((i) => i.surface === 'meeting_label.label'),
      (i) => i.targetId,
    );
    for (const [labelId, list] of labelGroups) {
      fieldTasks.push({
        key: `label:${labelId}`,
        text: (labelMap.get(labelId) as TakenLabel).label,
        maxLen: MAX_LENGTH_BY_SURFACE['meeting_label.label'],
        selections: list,
      });
    }

    const segmentGroups = groupBy(
      input.items.filter((i) => i.surface === 'transcript_segment.text' || i.surface === 'transcript_segment.speaker_label'),
      (i) => i.targetId,
    );
    for (const [segId, list] of segmentGroups) {
      const row = segMap.get(segId) as LockedSegment;
      const textSel = list.filter((i) => i.surface === 'transcript_segment.text');
      const speakerSel = list.filter((i) => i.surface === 'transcript_segment.speaker_label');
      if (textSel.length > 0) {
        fieldTasks.push({
          key: `seg.text:${segId}`,
          text: row.text,
          maxLen: MAX_LENGTH_BY_SURFACE['transcript_segment.text'],
          selections: textSel,
        });
      }
      if (speakerSel.length > 0) {
        fieldTasks.push({
          key: `seg.speaker:${segId}`,
          text: row.speaker_label,
          maxLen: MAX_LENGTH_BY_SURFACE['transcript_segment.speaker_label'],
          selections: speakerSel,
        });
      }
    }

    const resultGroups = groupBy(
      input.items.filter((i) => i.surface === 'meeting_result.summary' || i.surface === 'meeting_result.decision'),
      (i) => i.targetId,
    );
    for (const [resId, list] of resultGroups) {
      const row = resMap.get(resId) as LockedResult;
      const sumSel = list.filter((i) => i.surface === 'meeting_result.summary');
      if (sumSel.length > 0) {
        fieldTasks.push({
          key: `res.summary:${resId}`,
          text: row.summary,
          maxLen: MAX_LENGTH_BY_SURFACE['meeting_result.summary'],
          selections: sumSel,
        });
      }
      const decisions = decisionStrings(row.decisions) ?? [];
      for (const [idxKey, decSel] of groupBy(
        list.filter((i) => i.surface === 'meeting_result.decision'),
        (i) => String(i.decisionIndex),
      )) {
        const idx = Number(idxKey);
        fieldTasks.push({
          key: `res.decision:${resId}:${idx}`,
          text: decisions[idx] as string,
          maxLen: MAX_LENGTH_BY_SURFACE['meeting_result.decision'],
          selections: decSel,
        });
      }
    }

    const actionGroups = groupBy(
      input.items.filter((i) => i.surface === 'action_item.title' || i.surface === 'action_item.who_drafted' || i.surface === 'action_item.when_drafted'),
      (i) => i.targetId,
    );
    for (const [itemId, list] of actionGroups) {
      const row = itemMap.get(itemId) as LockedActionItem;
      const titleSel = list.filter((i) => i.surface === 'action_item.title');
      const whoSel = list.filter((i) => i.surface === 'action_item.who_drafted');
      const whenSel = list.filter((i) => i.surface === 'action_item.when_drafted');
      if (titleSel.length > 0) {
        fieldTasks.push({
          key: `item.title:${itemId}`,
          text: row.title,
          maxLen: MAX_LENGTH_BY_SURFACE['action_item.title'],
          selections: titleSel,
        });
      }
      if (whoSel.length > 0) {
        fieldTasks.push({
          key: `item.who:${itemId}`,
          text: row.who_drafted,
          maxLen: MAX_LENGTH_BY_SURFACE['action_item.who_drafted'],
          selections: whoSel,
        });
      }
      if (whenSel.length > 0) {
        fieldTasks.push({
          key: `item.when:${itemId}`,
          text: row.when_drafted,
          maxLen: MAX_LENGTH_BY_SURFACE['action_item.when_drafted'],
          selections: whenSel,
        });
      }
    }

    const chapterGroups = groupBy(
      input.items.filter((i) => i.surface === 'meeting_chapter.title'),
      (i) => i.targetId,
    );
    for (const [chapId, list] of chapterGroups) {
      const row = chapMap.get(chapId) as LockedChapter;
      fieldTasks.push({
        key: `chap.title:${chapId}`,
        text: row.title,
        maxLen: MAX_LENGTH_BY_SURFACE['meeting_chapter.title'],
        selections: list,
      });
    }

    const redactedByKey = await redactFieldsBatch(ctx.trx, fieldTasks);

    const nextMeetingTitle = titleSelections.length > 0 ? redactedByKey.get('meeting.title')! : null;
    const nextMeetingPlace = placeSelections.length > 0 ? redactedByKey.get('meeting.place')! : null;

    const segmentUpdates = new Map<string, { text: string; speakerLabel: string }>();
    for (const [segId] of segmentGroups) {
      const row = segMap.get(segId) as LockedSegment;
      segmentUpdates.set(segId, {
        text: redactedByKey.get(`seg.text:${segId}`) ?? row.text,
        speakerLabel: redactedByKey.get(`seg.speaker:${segId}`) ?? row.speaker_label,
      });
    }

    const resultUpdates = new Map<string, { summary: string; decisions: string[] | null }>();
    for (const [resId, list] of resultGroups) {
      const row = resMap.get(resId) as LockedResult;
      // Decisions of a malformed row (an entry that is not text) cannot be selected: null keeps them as stored, so redacting its summary never empties them.
      const nextDecisions = decisionStrings(row.decisions);
      for (const [idxKey] of groupBy(
        list.filter((i) => i.surface === 'meeting_result.decision'),
        (i) => String(i.decisionIndex),
      )) {
        const idx = Number(idxKey);
        nextDecisions![idx] = redactedByKey.get(`res.decision:${resId}:${idx}`)!;
      }
      resultUpdates.set(resId, {
        summary: redactedByKey.get(`res.summary:${resId}`) ?? row.summary,
        decisions: nextDecisions,
      });
    }

    const actionUpdates = new Map<string, { title: string; whoDrafted: string; whenDrafted: string; flags: ItemFlag[] }>();
    for (const [itemId] of actionGroups) {
      const row = itemMap.get(itemId) as LockedActionItem;
      const redactedTitle = redactedByKey.get(`item.title:${itemId}`);
      const nextTitle = redactedTitle ?? row.title;
      const existingFlags = Array.isArray(row.flags) ? (row.flags as ItemFlag[]) : [];
      actionUpdates.set(itemId, {
        title: nextTitle,
        whoDrafted: redactedByKey.get(`item.who:${itemId}`) ?? row.who_drafted,
        whenDrafted: redactedByKey.get(`item.when:${itemId}`) ?? row.when_drafted,
        flags: redactedTitle !== undefined ? flagsAfterEdit(existingFlags, nextTitle) : existingFlags,
      });
    }

    const chapterUpdates = new Map<string, string>();
    for (const [chapId] of chapterGroups) {
      chapterUpdates.set(chapId, redactedByKey.get(`chap.title:${chapId}`)!);
    }

    // D5: Drop the recorder's own draft translations before row updates (so count includes draft summary translations
    // that triggers would otherwise clear) and drop private Vy results + cancel running runs via the kernel command.
    const droppedTranslations = await dropDraftTranslations(ctx.trx, ctx.orgId, input.meetingId, userId);

    const droppedVy = await ctx.run<{ cancelled: number; removed: number }>('kernel.member_vy.subject_results.drop', {
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });

    // A note made from this meeting's text goes with the redaction as the private Vy results do: a procedure Vy drafted from the transcript and the recorder saved (#5888), and an org note saved from the
    // summary by any reader (#6036, source_kind 'summary'). The notes and their versions are deleted by the recorder-only function (refused for anyone else), whatever their kind. The recorder may write
    // a procedure again from the redacted transcript, and a reader may save the summary again.
    // The recorder is told only how many of them are their own (#7693, the rule of the other members' Vy results, #6038): the definer deletes the notes and to-dos of every member, and a count of the others' would tell
    // the recorder that another member saved a private note (a private note and a to-do are no one else's to know of, ADR-0067). The rest, the definer's total less the recorder's own, goes to the audit row alone.
    // The dialog says as a rule, with no number, that every member's go.
    // The recorder's own are counted by a definer of this module (meetings code may not name the notes schema, plan 5.4): ludy_meetings.procedure_notes_own_count, which matches the rows by the same condition the
    // delete below uses (`source_notes_drop(..., 'all')`, supabase/migrations/20270505130000_ludy_meetings_todo_erasure.sql: the org and `source_meeting_id` = this meeting, no other condition), narrowed to the recorder's own
    // notes and to-dos, so no own row is counted that the delete keeps and none is missed (supabase/migrations/20270514070000_ludy_meetings_procedure_notes_own_count.sql). The meeting row is locked above, but a reader
    // saving the summary as a note takes no meeting lock, so a note saved between this read and the delete can only add to the total: the other members' count is the total less the recorder's own, never negative
    // (the own count is clamped to the total).
    const ownNotes = Number((await sql<{ n: number }>`SELECT ludy_meetings.procedure_notes_own_count(${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0);
    const notesTotal = Number((await sql<{ n: number }>`SELECT ludy_meetings.procedure_notes_erase(${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0);
    const droppedOwnNotes = Math.min(ownNotes, notesTotal);
    const droppedOtherNotes = notesTotal - droppedOwnNotes;

    // The quote of a roadmap signal, the title and description of a triage item (#6037), and the unedited deal-update note kept as a task description (#6245) made from this meeting's text go with the redaction too: a value redacted here would stay in them. The recorder's
    // own definer clears them (the signal and the item stay, with their votes, statuses and counts; the task keeps its title and status) and says how many rows it changed, never what they held.
    const clearedCopies = Number((await sql<{ n: number }>`SELECT ludy_meetings.meeting_copies_clear(${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0);

    // The recorder's live transcript preview (live_line, #4557) is not a surface they review or select from, so no candidate is listed for it, yet it is the model's transcription of the same audio and it
    // feeds the next live notes run: a number redacted from the draft would come back through it. A redaction therefore clears the text of the preview whole, as it drops the private Vy results. A line
    // is not deleted but blanked (deleted and written again as a silent piece, '' at the same seq): the preview's progress is the highest seq it holds, so the next window must still start after it
    // and not read the audio again. A silent piece is never shown and never read as text. The meeting row is held (above); a tick that copies a window of new audio at the same moment adds text of its own,
    // which is new audio and not redacted text coming back.
    const clearedLiveLines = await clearLiveLines(ctx.trx, ctx.orgId, input.meetingId);

    // The follow-up mails hold a copy of the text (the shared summary, decisions and owners, or the note the recorder wrote from them; #3016): a number redacted from the draft would stay in a mail sent from it,
    // and go out with a mail still queued. They go with the redaction, as they go with a meeting's delete and an erasure (the mail guard lets only the payload and subject be dropped; a queued mail then
    // fails to render, rather than send the text).
    const droppedQueuedMails = await countUnsentFollowupMails(ctx, input.meetingId);
    const mailPayloads = await dropFollowupPayloads(ctx, input.meetingId);

    if (nextMeetingTitle !== null || nextMeetingPlace !== null) {
      await ctx.trx
        .updateTable('ludy_meetings.meeting')
        .set({
          ...(nextMeetingTitle === null ? {} : { title: nextMeetingTitle }),
          ...(nextMeetingPlace === null ? {} : { place: nextMeetingPlace }),
          updated_at: sql<Date>`pg_catalog.now()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .execute();
    }
    // The rough notes: the stamp moves, so a save of the notes from an editor opened before this redaction is refused (NOTES_STALE) and cannot put the old text back.
    if (noteGroups.size > 0) {
      const ids = [...noteGroups.keys()].sort();
      const bodies = ids.map((id) => redactedByKey.get(`note.body:${id}`)!);
      await sql`
        UPDATE ludy_meetings.meeting_note AS n
        SET body = u.body,
            updated_at = pg_catalog.now()
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(ids)}::uuid[]),
          pg_catalog.unnest(${sql.val(bodies)}::text[])
        ) AS u(id, body)
        WHERE n.org_id = ${ctx.orgId}::uuid
          AND n.meeting_id = ${input.meetingId}::uuid
          AND n.id = u.id`.execute(ctx.trx);
    }
    // The labels: each was taken out above and comes back with its redacted text, in the recorder's name and with the creation time it had (so its place in the list does not move). A redacted text that is
    // another label of the meeting by the table's unique index (the same text in any case) is simply not put back twice.
    if (labelGroups.size > 0) {
      const ids = [...labelGroups.keys()].sort();
      // Stored composed (NFC) like every label row: the filter of the search compares it with the text a member types (#12250).
      const labels = ids.map((id) => composedLabel(redactedByKey.get(`label:${id}`)!));
      const createdAts = ids.map((id) => (labelMap.get(id) as TakenLabel).created_at);
      await sql`
        INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by, created_at)
        SELECT ${ctx.orgId}::uuid, ${input.meetingId}::uuid, u.label, ${userId}::uuid, u.created_at
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(labels)}::text[]),
          pg_catalog.unnest(${sql.val(createdAts)}::timestamptz[])
        ) WITH ORDINALITY AS u(label, created_at, ord)
        ORDER BY u.ord
        ON CONFLICT DO NOTHING`.execute(ctx.trx);
    }
    if (segmentUpdates.size > 0) {
      const ids = [...segmentUpdates.keys()];
      const texts = ids.map((id) => segmentUpdates.get(id)!.text);
      const speakers = ids.map((id) => segmentUpdates.get(id)!.speakerLabel);
      await sql`
        UPDATE ludy_meetings.transcript_segment AS s
        SET text = u.text,
            speaker_label = u.speaker_label,
            updated_at = pg_catalog.now()
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(ids)}::uuid[]),
          pg_catalog.unnest(${sql.val(texts)}::text[]),
          pg_catalog.unnest(${sql.val(speakers)}::text[])
        ) AS u(id, text, speaker_label)
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND s.meeting_id = ${input.meetingId}::uuid
          AND s.id = u.id`.execute(ctx.trx);
    }
    if (resultUpdates.size > 0) {
      const ids = [...resultUpdates.keys()];
      const summaries = ids.map((id) => resultUpdates.get(id)!.summary);
      const decisionsJson = ids.map((id) => {
        const next = resultUpdates.get(id)!.decisions;
        return next === null ? null : JSON.stringify(next);
      });
      await sql`
        UPDATE ludy_meetings.meeting_result AS r
        SET summary = u.summary,
            decisions = COALESCE(u.decisions::jsonb, r.decisions),
            updated_at = pg_catalog.now()
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(ids)}::uuid[]),
          pg_catalog.unnest(${sql.val(summaries)}::text[]),
          pg_catalog.unnest(${sql.val(decisionsJson)}::text[])
        ) AS u(id, summary, decisions)
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.meeting_id = ${input.meetingId}::uuid
          AND r.id = u.id`.execute(ctx.trx);
    }
    // Suggested draft items: the table's own update. Accepted draft items (#6071): the update policy hides them, so the write is the definer that takes spans and stamps and never text; it
    // re-detects each span under the row lock and puts the fixed mark of its kind there, so the text the command computed above is only what the checks (length, mismatch) ran on.
    const isAccepted = (id: string) => (itemMap.get(id) as LockedActionItem).status === 'accepted';
    const suggestedIds = [...actionUpdates.keys()].filter((id) => !isAccepted(id));
    const acceptedIds = [...actionUpdates.keys()].filter((id) => isAccepted(id));
    if (suggestedIds.length > 0) {
      const ids = suggestedIds;
      const titles = ids.map((id) => actionUpdates.get(id)!.title);
      const whoList = ids.map((id) => actionUpdates.get(id)!.whoDrafted);
      const whenList = ids.map((id) => actionUpdates.get(id)!.whenDrafted);
      const flagsJson = ids.map((id) => JSON.stringify(actionUpdates.get(id)!.flags));
      await sql`
        UPDATE ludy_meetings.action_item AS i
        SET title = u.title,
            who_drafted = u.who_drafted,
            when_drafted = u.when_drafted,
            flags = u.flags::jsonb,
            updated_at = pg_catalog.now()
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(ids)}::uuid[]),
          pg_catalog.unnest(${sql.val(titles)}::text[]),
          pg_catalog.unnest(${sql.val(whoList)}::text[]),
          pg_catalog.unnest(${sql.val(whenList)}::text[]),
          pg_catalog.unnest(${sql.val(flagsJson)}::text[])
        ) AS u(id, title, who_drafted, when_drafted, flags)
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.meeting_id = ${input.meetingId}::uuid
          AND i.id = u.id`.execute(ctx.trx);
    }
    if (acceptedIds.length > 0) {
      const FIELD_OF_SURFACE: Record<string, 'title' | 'who_drafted' | 'when_drafted'> = {
        'action_item.title': 'title',
        'action_item.who_drafted': 'who_drafted',
        'action_item.when_drafted': 'when_drafted',
      };
      const spans: Record<string, Partial<Record<'title' | 'who_drafted' | 'when_drafted', Array<{ start: number; kind: string }>>>> = {};
      for (const id of acceptedIds) {
        const byField: Partial<Record<'title' | 'who_drafted' | 'when_drafted', Array<{ start: number; kind: string }>>> = {};
        for (const sel of actionGroups.get(id) ?? []) {
          const field = FIELD_OF_SURFACE[sel.surface]!;
          (byField[field] ??= []).push({ start: sel.startPos, kind: sel.kind });
        }
        spans[id] = byField;
      }
      const stamps = acceptedIds.map((id) => (itemMap.get(id) as LockedActionItem).version);
      try {
        const { rows } = await sql<{ n: number }>`
          SELECT ludy_meetings.action_item_redact_write(
            ${input.meetingId}::uuid,
            ${sql.val(acceptedIds)}::uuid[],
            ${sql.val(stamps)}::timestamptz[],
            ${JSON.stringify(spans)}::jsonb
          ) AS n`.execute(ctx.trx);
        if (rows[0]?.n !== acceptedIds.length) throw staleError();
      } catch (error) {
        // The definer refuses with fixed codes; the command answers with the same errors as for every other surface.
        if (error instanceof DomainError) throw error;
        const message = error instanceof Error ? error.message : '';
        if (message.includes('REDACTION_STALE')) throw staleError();
        if (message.includes('REDACTION_SPAN_MISMATCH')) throw mismatchError();
        if (message.includes('MEETINGS_FORBIDDEN')) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can redact its draft');
        throw error;
      }
    }
    if (chapterUpdates.size > 0) {
      const ids = [...chapterUpdates.keys()];
      const titles = ids.map((id) => chapterUpdates.get(id)!);
      await sql`
        UPDATE ludy_meetings.meeting_chapter AS c
        SET title = u.title,
            updated_at = pg_catalog.now()
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(ids)}::uuid[]),
          pg_catalog.unnest(${sql.val(titles)}::text[])
        ) AS u(id, title)
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.meeting_id = ${input.meetingId}::uuid
          AND c.id = u.id`.execute(ctx.trx);
    }

    let emailCount = 0;
    let phoneCount = 0;
    let nationalIdCount = 0;
    let taxCodeCount = 0;
    let bankAccountCount = 0;
    for (const item of input.items) {
      if (item.kind === 'email') emailCount += 1;
      else if (item.kind === 'phone') phoneCount += 1;
      else if (item.kind === 'national_id') nationalIdCount += 1;
      else if (item.kind === 'tax_code') taxCodeCount += 1;
      else bankAccountCount += 1;
    }
    // The private Vy results of the OTHER members (#6038): the member-scoped drop above reaches the recorder's own alone, yet another member's summary, translation, chapters or proposal of this meeting holds
    // the value just redacted, sealed to them, for up to 30 days. They go here, once every row is rewritten (the command is one transaction: a failure above leaves them as they were), by the recorder-only
    // definer, which checks the recorder again under the meeting row lock. Its count is the other members' results removed; the recorder's own are in droppedVyResults.
    const droppedOtherVy = Number((await sql<{ n: number }>`SELECT ludy_meetings.redact_drop_private_results(${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0);
    // Drop short-lived post-meeting summary email previews for this meeting so redacted values cannot render in queued mail (#13619).
    await sql`SELECT ludy_meetings.summary_mail_preview_clear(${input.meetingId}::uuid)`.execute(ctx.trx);

    const redactedCount = input.items.length;
    // The items whose title was redacted and that already have a task: the task was made from the title as it was and keeps it (#6071).
    const keepTaskIds = [
      ...new Set(
        [...actionGroups]
          .filter(([itemId, list]) => list.some((i) => i.surface === 'action_item.title') && (itemMap.get(itemId) as LockedActionItem).task_id != null)
          .map(([itemId]) => (itemMap.get(itemId) as LockedActionItem).task_id as string),
      ),
    ];
    // The recorder is told only about the tasks they may open under their own row security (#6090, #7725): a task of a private project they are not part of, another legal entity, or a foreign org is
    // excluded from both the link list and the answer count (matching #7693 so the answer never discloses that hidden tasks exist). The hidden count goes to the audit row alone (`tasksKeepTitleHidden`).
    // Ids only, never a title (it holds the redacted value), and at most REDACTION_TASK_LINKS_MAX.
    const visibleTaskIds =
      keepTaskIds.length === 0 ? [] : (await ctx.trx.selectFrom('ludy_kernel.task').select('id').where('org_id', '=', ctx.orgId).where('id', 'in', keepTaskIds).orderBy('id').execute()).map((t) => t.id);
    const tasksKeepTitle = visibleTaskIds.length;
    const tasksKeepTitleHidden = keepTaskIds.length - visibleTaskIds.length;
    const targetIds = [...new Set(input.items.map((i) => i.targetId))].sort();

    // Audit records target IDs and counts only; never raw text or hidden values.
    ctx.audit({
      meetingId: input.meetingId,
      targetIds,
      redactedCount,
      emailCount,
      phoneCount,
      nationalIdCount,
      taxCodeCount,
      bankAccountCount,
      droppedVyResults: droppedVy.removed,
      droppedOtherVyResults: droppedOtherVy,
      cancelledVyRuns: droppedVy.cancelled,
      droppedTranslations,
      clearedLiveLines,
      droppedOwnNotes,
      droppedOtherNotes,
      clearedCopies,
      mailPayloads,
      droppedQueuedMails,
      tasksKeepTitle,
      tasksKeepTitleHidden,
    });

    const countsByKind: RedactionCountsByKind = {
      email: emailCount,
      phone: phoneCount,
      national_id: nationalIdCount,
      tax_code: taxCodeCount,
      bank_account: bankAccountCount,
    };

    return zTranscriptRedacted.parse({
      meetingId: input.meetingId,
      redactedCount,
      countsByKind,
      droppedVyResults: droppedVy.removed,
      cancelledVyRuns: droppedVy.cancelled,
      droppedTranslations,
      droppedQueuedMails,
      droppedOwnNotes,
      tasksKeepTitle,
      taskIds: visibleTaskIds.slice(0, REDACTION_TASK_LINKS_MAX),
      tasksOpenable: visibleTaskIds.length,
    });
  },
  });

  return [transcriptRedact];
}

export const redactQueries = [transcriptRedactCandidates];
