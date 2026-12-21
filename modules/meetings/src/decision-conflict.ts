// SPDX-License-Identifier: AGPL-3.0-only
// A decision of the draft that contradicts an earlier one of the same series (#6097). The recorder's Vy compares the decisions of the DRAFT (the recorder's own draft result) with the PUBLISHED decisions of the
// earlier meetings of the same series that the caller reads (at most DECISION_CONFLICT_EARLIER_MAX lines, newest meeting first), and the API shows the checked conflicts to the recorder before they publish.
//
// meetings.decision_conflict.facts    the two lists above, as a read in the caller's own context: the recorder only, no series means nothing earlier, and row security hides every meeting the caller does not read
//                                     (an attendees-only meeting they are not a reader of is not a row), so nothing of an unread meeting, not even that it exists, can reach the model.
// meetings.decision_conflict.status   whether this deployment lets the recorder's Vy do it, for the card.
// meetings.decision_conflict.start    the recorder's own Vy run (the kernel's run.start checks vy.use, the kill switches and the budget before any call). It takes a random subject: the run's result row
//                                     holds counts and no text, so a meeting's delete has nothing of it to drop beyond the row's own expiry.
// Nothing about the answer is stored and nothing is sent or published; the card never blocks the publish.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  DECISION_CONFLICT_DRAFT_MAX,
  DECISION_CONFLICT_EARLIER_MAX,
  DECISION_CONFLICT_LINE_MAX,
  zDecisionConflictFacts,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  type DecisionConflictFacts,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';

export const DECISION_CONFLICT_FEATURE = 'meetings.decision_conflict';
// How many earlier meetings of the series are looked at: the newest ones, which is where a decision still in force is.
export const EARLIER_MEETINGS_MAX = 8;
// Candidate earlier series meetings are scanned in bounded keyset batches (up to 16 * 8 = 128 candidates)
// so newer meetings holding only invisible/control/bidi-only decision strings cannot starve older series meetings
// that hold real published decisions.
export const EARLIER_MEETINGS_BATCH_SIZE = 16;
export const EARLIER_MEETINGS_MAX_BATCHES = 8;

const CONTROL_AND_SPACE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\s]+/gu;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to compare the decisions');
const normalizeLimit = (max: number): number => (Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0);

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor a valid ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date }): Date {
  return 'now' in ctx && ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date();
}

/** Maps a non-null `vyReason(ctx)` refusal to the decision-conflict DomainError code and HTTP status (fail closed). */
export function assertDecisionConflictVyAllowed(reason: Awaited<ReturnType<typeof vyReason>>): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
}

export function cleanDecisionLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(CONTROL_AND_SPACE, ' ').trim();
  if (text === '') return null;
  if (text.length <= DECISION_CONFLICT_LINE_MAX) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > DECISION_CONFLICT_LINE_MAX) break;
    out += ch;
  }
  const trimmed = out.trim();
  return trimmed === '' ? null : trimmed;
}

/** Collects at most `max` non-empty cleaned decision lines without scanning or allocating beyond the cap. */
export function collectCleanDecisionLines(decisions: unknown, max: number): string[] {
  if (!Array.isArray(decisions)) return [];
  const limit = normalizeLimit(max);
  if (limit === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < decisions.length && out.length < limit; i += 1) {
    const cleaned = cleanDecisionLine(decisions[i]);
    if (cleaned !== null) out.push(cleaned);
  }
  return out;
}

export interface DecisionConflictMeeting {
  id: string;
  recorder_user_id: string;
  series_id: string | null;
  held_at_raw: string;
}

// Loads the meeting metadata needed by decision-conflict handlers in one query (id, recorder_user_id, series_id,
// held_at_raw, text_retention_date), failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past
// its text retention date relative to `now`.
export async function readDecisionConflictMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<DecisionConflictMeeting> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'series_id',
      sql<string>`coalesce(started_at, created_at)::text`.as('held_at_raw'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    series_id: meeting.series_id,
    held_at_raw: meeting.held_at_raw,
  };
}

// One start of a recorder's decision-conflict check at a time: a transaction-scoped advisory lock per (org, user).
// Taken before lockMeeting so parallel double-clicks or tabs serialize cleanly against kernel.member_vy.run.live
// (rejecting with 409 VY_RUN_BUSY instead of superseding an active run or causing double LLM spend) without
// deadlocking against meeting mutations. Released at commit or rollback.
export async function lockDecisionConflictStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = `${DECISION_CONFLICT_FEATURE}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export const decisionConflictFacts = defineQuery({
  name: 'meetings.decision_conflict.facts',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<DecisionConflictFacts> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readDecisionConflictMeeting(ctx, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw recorderOnly();
    assertDecisionConflictVyAllowed(await vyReason(ctx));
    const draftRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('decisions')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .executeTakeFirst();
    const draft = collectCleanDecisionLines(draftRow?.decisions, DECISION_CONFLICT_DRAFT_MAX);
    // No series, no earlier meeting to compare with (no guess from titles, as everywhere in Meetings).
    if (meeting.series_id === null || draft.length === 0) return zDecisionConflictFacts.parse({ draft, earlier: [] });
    const todayVn = vnDay(now);
    // Published rows only, joined under the caller's own row security (a published result is read by the readers of its meeting)
    // and scanned in bounded keyset batches so draft-only, decision-less, malformed-JSONB, or invisible-character-only meetings
    // cannot starve older meetings with real published decisions.
    const earlier: DecisionConflictFacts['earlier'] = [];
    let meetingsIncluded = 0;
    let cursor: { heldAtRaw: string; id: string } = {
      heldAtRaw: meeting.held_at_raw,
      id: input.meetingId,
    };
    for (
      let batch = 0;
      batch < EARLIER_MEETINGS_MAX_BATCHES &&
      meetingsIncluded < EARLIER_MEETINGS_MAX &&
      earlier.length < DECISION_CONFLICT_EARLIER_MAX;
      batch += 1
    ) {
      const rows = await ctx.trx
        .selectFrom('ludy_meetings.meeting as m')
        .innerJoin('ludy_meetings.meeting_result as r', (join) =>
          join.onRef('r.org_id', '=', 'm.org_id').onRef('r.meeting_id', '=', 'm.id').on('r.stage', '=', 'published'),
        )
        .select([
          'm.id',
          sql<string>`coalesce(m.started_at, m.created_at)::text`.as('held_at_raw'),
          sql<string>`pg_catalog.to_char(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')`.as('held_on'),
          'r.decisions',
        ])
        .where('m.org_id', '=', ctx.orgId)
        .where('r.org_id', '=', ctx.orgId)
        .where('m.series_id', '=', meeting.series_id)
        .where('m.id', '<>', input.meetingId)
        .where(
          sql<boolean>`(coalesce(m.started_at, m.created_at), m.id) < (${cursor.heldAtRaw}::timestamptz, ${cursor.id}::uuid)`,
        )
        // A meeting past its text date is gone for every reader; the nightly purge may not have run yet.
        .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', todayVn)]))
        .where(
          sql<boolean>`CASE
            WHEN pg_catalog.jsonb_typeof(r.decisions) = 'array' THEN
              pg_catalog.jsonb_array_length(r.decisions) > 0
              AND EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(value)
                WHERE pg_catalog.jsonb_typeof(d.value) = 'string'
                  AND (d.value #>> '{}') !~ '^[[:space:]]*$'
              )
            ELSE false
          END`,
        )
        .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
        .orderBy('m.id', 'desc')
        .limit(EARLIER_MEETINGS_BATCH_SIZE)
        .execute();
      if (rows.length === 0) break;
      for (const row of rows) {
        if (meetingsIncluded >= EARLIER_MEETINGS_MAX || earlier.length >= DECISION_CONFLICT_EARLIER_MAX) break;
        const cleaned = collectCleanDecisionLines(row.decisions, DECISION_CONFLICT_EARLIER_MAX - earlier.length);
        if (cleaned.length === 0) continue;
        meetingsIncluded += 1;
        for (const text of cleaned) {
          earlier.push({ meetingId: row.id, heldOn: row.held_on, text });
        }
      }
      if (rows.length < EARLIER_MEETINGS_BATCH_SIZE) break;
      const last = rows[rows.length - 1];
      if (!last) break;
      cursor = { heldAtRaw: last.held_at_raw, id: last.id };
    }
    return zDecisionConflictFacts.parse({ draft, earlier });
  },
});

// Whether this deployment lets the recorder's Vy compare the decisions, for the card.
export const decisionConflictStatus = defineQuery({
  name: 'meetings.decision_conflict.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await readDecisionConflictMeeting(ctx, input.meetingId);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// Starts the recorder's own Vy run for this draft's decisions: the recorder only, serialized per (org, user)
// and against meeting mutations so parallel clicks or concurrent deletion/retention expiry cannot launch
// duplicate metered runs or supersede an active run. Nothing is read or sent here.
export const decisionConflictStart = defineCommand({
  name: 'meetings.decision_conflict.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const preMeeting = await readDecisionConflictMeeting(ctx, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly();
    await lockDecisionConflictStart(ctx.trx, ctx.orgId, userId);
    try {
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
        // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
        // Distinguish a concurrent recorder transfer on a still-readable, unexpired meeting (403)
        // from concurrent deletion or retention expiry (404).
        const readable = await readDecisionConflictMeeting(ctx, input.meetingId, now);
        if (readable.recorder_user_id !== userId) throw recorderOnly();
      }
      throw error;
    }
    const meeting = await readDecisionConflictMeeting(ctx, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw recorderOnly();
    assertDecisionConflictVyAllowed(await vyReason(ctx));
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: DECISION_CONFLICT_FEATURE });
    if (live.status !== 'ok' || live.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already checking decision conflicts for you; wait for it to finish');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: DECISION_CONFLICT_FEATURE,
      subjectType: DECISION_CONFLICT_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const decisionConflictCommands = [decisionConflictStart];
export const decisionConflictQueries = [decisionConflictStatus, decisionConflictFacts];
