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
import { vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const DECISION_CONFLICT_FEATURE = 'meetings.decision_conflict';
// How many earlier meetings of the series are looked at: the newest ones, which is where a decision still in force is.
const EARLIER_MEETINGS_MAX = 8;

const CONTROL_AND_SPACE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\s]+/gu;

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

const linesOf = (decisions: unknown): string[] =>
  Array.isArray(decisions) ? decisions.map(cleanDecisionLine).filter((t): t is string => t !== null) : [];

async function readerOfDraft(trx: QueryContext['trx'], orgId: string, meetingId: string, userId: string) {
  const meeting = await openMeeting(trx, orgId, meetingId);
  if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to compare the decisions');
  return meeting;
}

export const decisionConflictFacts = defineQuery({
  name: 'meetings.decision_conflict.facts',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<DecisionConflictFacts> => {
    const userId = userOf(ctx.actor);
    await readerOfDraft(ctx.trx, ctx.orgId, input.meetingId, userId);
    const own = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['series_id', sql<string>`coalesce(started_at, created_at)::text`.as('at')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    const draftRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('decisions')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .executeTakeFirst();
    const draft = linesOf(draftRow?.decisions).slice(0, DECISION_CONFLICT_DRAFT_MAX);
    // No series, no earlier meeting to compare with (no guess from titles, as everywhere in Meetings).
    if (!own || own.series_id === null || draft.length === 0) return zDecisionConflictFacts.parse({ draft, earlier: [] });
    // Published rows only, joined under the caller's own row security (a published result is read by the readers of its meeting)
    // before applying the meeting cap, so draft-only or decision-less meetings cannot starve older meetings with published decisions.
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting as m')
      .innerJoin('ludy_meetings.meeting_result as r', (join) =>
        join.onRef('r.org_id', '=', 'm.org_id').onRef('r.meeting_id', '=', 'm.id').on('r.stage', '=', 'published'),
      )
      .select([
        'm.id',
        sql<string>`pg_catalog.to_char(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')`.as('held_on'),
        'r.decisions',
      ])
      .where('m.org_id', '=', ctx.orgId)
      .where('r.org_id', '=', ctx.orgId)
      .where('m.series_id', '=', own.series_id)
      .where('m.id', '<>', input.meetingId)
      .where(sql<boolean>`(coalesce(m.started_at, m.created_at), m.id) < (${own.at}::timestamptz, ${input.meetingId}::uuid)`)
      // A meeting past its text date is gone for every reader; the nightly purge may not have run yet.
      .where(sql<boolean>`(m.text_retention_date IS NULL OR m.text_retention_date > ${vnDay(new Date())}::date)`)
      .where(sql<boolean>`pg_catalog.jsonb_array_length(r.decisions) > 0`)
      .where(
        sql<boolean>`EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(value)
          WHERE pg_catalog.jsonb_typeof(d.value) = 'string'
            AND (d.value #>> '{}') !~ '^[[:space:]]*$'
        )`,
      )
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(EARLIER_MEETINGS_MAX)
      .execute();
    const earlier: DecisionConflictFacts['earlier'] = [];
    for (const row of rows) {
      if (earlier.length >= DECISION_CONFLICT_EARLIER_MAX) break;
      for (const text of linesOf(row.decisions)) {
        if (earlier.length >= DECISION_CONFLICT_EARLIER_MAX) break;
        earlier.push({ meetingId: row.id, heldOn: row.held_on, text });
      }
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
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// Starts the recorder's own Vy run for this draft's decisions: the recorder only, with the deployment's switch on. The kernel's run.start then checks vy.use, the kill switches, the global ai switch and the
// budget, and makes the member's Vy and this run. Nothing is read or sent here.
export const decisionConflictStart = defineCommand({
  name: 'meetings.decision_conflict.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    await readerOfDraft(ctx.trx, ctx.orgId, input.meetingId, userId);
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: DECISION_CONFLICT_FEATURE, subjectType: DECISION_CONFLICT_FEATURE, subjectId: randomUUID() });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const decisionConflictCommands = [decisionConflictStart];
export const decisionConflictQueries = [decisionConflictStatus, decisionConflictFacts];
