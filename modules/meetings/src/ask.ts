// SPDX-License-Identifier: AGPL-3.0-only
// The member's Vy answering a question across the meetings they read, the parts that never read a private result row (Meetings A3, #3161, plan docs/plan/meetings-integrations.md
// section 4.2, ADR-0049 stage A): the lines the member's own search finds, the box's status and the start of the run. The model call and the checks of the answer are in apps/kernel
// and packages/agent. Nothing here stores a question or an answer, and no table is written: the run's own bookkeeping (the kernel's run and its counts-only result row) is the only trace.
//
// The lines are found with the search of L2 (meetings.search), through the same helper, in the member's own transaction: the definer keeps the lines the member reads (the recorder one
// stage of their own meeting, the working draft while a draft line exists in it and the published lines otherwise (#4940), any other reader the published lines of a meeting they read, an owner or admin who is no reader nothing, a meeting past its text date none) and the rows are read
// under row security, which decides again for each. No new door to a meeting's text exists. The search wants every word, so the question is cut to its significant words in code and asked in a few
// passes (all the words, then the strongest ones alone); the lines are ranked by how many words they hold and cut to at most 40 lines from at most 8 meetings.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  ASK_LINES_MAX,
  ASK_MEETINGS_MAX,
  askKeywords,
  askQueries,
  askRank,
  askWindowStartDay,
  zAskEmpty,
  zAskInput,
  zAskLines,
  zAskStarted,
  zAskStatus,
  type AskLines,
  type AskStatus,
  type AskTarget,
  type AskWindow,
  type MeetingSearchHit,
  type TranscriptStage,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { pageWithinWindow, WINDOW_PAGE } from './ask-window.ts';
import { findSearchHits } from './search.ts';
import { vnDay, vnDayStart } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { readingStage } from './reading-stage.ts';
import { ROLES, userOf } from './transcript.ts';

export const ASK_FEATURE = 'meetings.ask';
const MODULE = 'meetings';
// The lines one single-word pass may add: a common word matches a lot, so its pass is short.
const SINGLE_PASS_LINES = 15;

/**
 * The lines to give the model for a question, in the order to give them: found by the passes, one line once, those holding the most of the question's words first (ties in the order the search
 * gave them, which is its own recency order), at most ASK_LINES_MAX of them and from at most ASK_MEETINGS_MAX meetings (a line of a ninth meeting is left out, not another line of an earlier one).
 */
export function pickLines(found: ReadonlyArray<MeetingSearchHit>, words: readonly string[]): MeetingSearchHit[] {
  const ranked = found.map((hit, order) => ({ hit, order, rank: askRank(hit.text, words) })).sort((a, b) => b.rank - a.rank || a.order - b.order);
  const meetings = new Set<string>();
  const picked: MeetingSearchHit[] = [];
  for (const { hit } of ranked) {
    if (picked.length >= ASK_LINES_MAX) break;
    if (!meetings.has(hit.meetingId) && meetings.size >= ASK_MEETINGS_MAX) continue;
    meetings.add(hit.meetingId);
    picked.push(hit);
  }
  return picked;
}

// The audit target type of a customer ask by what it names: the kernel's party and conversation and the CRM's deal.
const ASK_TARGET_ENTITY = { party: 'kernel.party', deal: 'crm.deal', thread: 'kernel.conversation' } as const;

// The most lines of one meeting read to pick the question's lines from (a transcript of an hour is a few hundred; the limit keeps one read bounded).
const MEETING_LINES_READ_MAX = 4000;

/**
 * The lines of ONE meeting for a question about it (#4815): the lines the caller reads, read under row security as for the search (the recorder reads their own draft lines and every published one,
 * a reader only the published lines of a meeting they read, an owner or admin who is no reader none, and a meeting past its text date none; a meeting the caller cannot read is "no lines", not an error).
 * The recorder's working draft while one exists, else the published lines (the stage a reader reads): the rule of the transcript page and the file (#4910). With words in the question only the lines holding at least one of them are given (none: no line, so nothing to
 * answer from); a question with no usable word (a general one) gets lines spread evenly over the meeting. At most ASK_LINES_MAX lines, those holding the most words first, handed over in the order of the transcript.
 */
export async function linesOfMeeting(trx: QueryContext['trx'], orgId: string, meetingId: string, words: readonly string[]): Promise<MeetingSearchHit[]> {
  // The stage first (a small read), so the cap below counts only the lines that are given: the recorder's working draft while one exists, else the published lines (#4910).
  const stage = await readingStage(trx, orgId, meetingId);
  const rows = await trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 's.org_id').onRef('m.id', '=', 's.meeting_id'))
    .select([
      's.id as segment_id',
      's.meeting_id',
      's.speaker_label',
      's.text',
      's.stage',
      sql<string>`s.start_seconds::text`.as('start_seconds'),
      'm.title',
      sql<string>`COALESCE(m.started_at, m.created_at)`.as('held_at'),
    ])
    .where('s.org_id', '=', orgId)
    .where('s.meeting_id', '=', meetingId)
    .where('s.stage', '=', stage)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(new Date()))]))
    .orderBy('s.start_seconds')
    .orderBy('s.id')
    .limit(MEETING_LINES_READ_MAX)
    .execute();
  const hits: MeetingSearchHit[] = rows
    .map((r) => ({
      meetingId: r.meeting_id,
      meetingTitle: r.title,
      heldAt: new Date(r.held_at).toISOString(),
      segmentId: r.segment_id,
      startSeconds: Number(r.start_seconds),
      speakerLabel: r.speaker_label,
      text: r.text,
      stage: r.stage as TranscriptStage,
    }));
  // A question with no usable word (a general one: "tóm tắt cuộc họp") gets lines spread evenly over the whole meeting, not only its first minutes.
  if (words.length === 0) {
    if (hits.length <= ASK_LINES_MAX) return hits;
    return Array.from({ length: ASK_LINES_MAX }, (_, i) => hits[Math.floor((i * hits.length) / ASK_LINES_MAX)] as MeetingSearchHit);
  }
  return pickLines(hits.filter((h) => askRank(h.text, words) > 0), words).sort((a, b) => a.startSeconds - b.startSeconds);
}

/**
 * The customer a target stands for: a party or a deal as it is, and for an Inbox thread (#5980 step 2) the party the thread is linked to, found HERE from the conversation and never sent by the client.
 * A thread resolves only when (1) the caller reads it (the read runs under the conversation's own row security, so a member limited to other channels, or without the right to read direct and email
 * threads, finds no row), (2) a person linked a contact to it, and (3) its sender is verified: any thread whose sender nobody vouched for (`sender_unverified`, such as an unverified email #2439, a
 * bio page inquiry #8160/#8164, or a lead form #8175) resolves to nothing, even when a person linked a contact to it, so an unverified sender can never lead the member's Vy to a customer's meetings.
 * Every other verified thread's contact is the platform's own account, confirmed by the platform. No row, no party or an unverified sender is `null`: "no lines", no run and no model call.
 */
async function customerOf(trx: QueryContext['trx'], orgId: string, target: AskTarget): Promise<{ kind: 'party' | 'deal'; id: string } | null> {
  if (target.kind !== 'thread') return { kind: target.kind, id: target.targetId };
  const thread = await trx
    .selectFrom('ludy_kernel.conversation as c')
    .select(['c.party_id', 'c.party_linked_by', 'c.kind', 'c.sender_unverified'])
    .where('c.org_id', '=', orgId)
    .where('c.id', '=', target.targetId)
    .executeTakeFirst();
  // A link a connected app made proves nothing about whose customer this is (#8221): only a person's link leads to the customer's meetings.
  if (!thread || thread.party_id === null || thread.party_linked_by !== 'person') return null;
  if (thread.kind === 'lead' || thread.sender_unverified !== false) return null;
  return { kind: 'party', id: thread.party_id };
}

/**
 * The lines for a question about ONE CUSTOMER (#5980): the meetings linked to the party or the deal that the caller reads, newest first and at most ASK_MEETINGS_MAX of them, and in each the lines
 * `linesOfMeeting` gives (the same reader rule: the recorder's working draft while one exists, else the published lines; a meeting the caller cannot read, an attendees-only one of someone else
 * or one past its text date, is not a row of the join, so it is neither a line nor a title). The link rows and the meetings are read under the policies of both tables, as the contact page's list of
 * meetings is, so the target opens no door a member does not already have. With words only the lines holding one of them go on, the ones holding most first, at most ASK_LINES_MAX in all; a question with
 * no usable word gets lines spread evenly over each meeting, the same number from each. The lines are handed over meeting by meeting (newest first), each in the order of its transcript. A party or a
 * deal with no readable meeting, or one that does not exist, is "no lines".
 * A window (#9189, A3d) keeps only the meetings that started on or after its first Vietnam calendar day (`askWindowStartDay`): a condition next to the retention one on the same join, so it only reads less, never
 * a meeting the policies would not show. `cut` is true when more meetings than ASK_MEETINGS_MAX matched in the window, so the oldest were left out (one row more than the cap is read to know).
 */
export async function linesOfTarget(trx: QueryContext['trx'], orgId: string, target: AskTarget, words: readonly string[], window?: AskWindow): Promise<{ lines: MeetingSearchHit[]; cut: boolean }> {
  const customer = await customerOf(trx, orgId, target);
  if (customer === null) return { lines: [], cut: false };
  const column = customer.kind === 'party' ? 'l.party_id' : 'l.deal_id';
  const firstDay = askWindowStartDay(window, vnDay(new Date()));
  let query = trx
    .selectFrom('ludy_meetings.meeting_link as l')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
    .select('m.id as meeting_id')
    .where('l.org_id', '=', orgId)
    .where(column, '=', customer.id)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(new Date()))]));
  // The window: only the meetings that started on or after its first Vietnam day (the start of the meeting, or its creation when it has none: the order's own key).
  if (firstDay !== null) query = query.where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${vnDayStart(firstDay)}::timestamptz`);
  const linked = await query
    .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
    .orderBy('m.id', 'desc')
    .limit(ASK_MEETINGS_MAX + 1)
    .execute();
  const distinct = [...new Set(linked.map((r) => r.meeting_id))];
  const cut = distinct.length > ASK_MEETINGS_MAX;
  const meetingIds = distinct.slice(0, ASK_MEETINGS_MAX);
  if (meetingIds.length === 0) return { lines: [], cut: false };
  const perMeeting: MeetingSearchHit[][] = [];
  for (const id of meetingIds) perMeeting.push(await linesOfMeeting(trx, orgId, id, words));
  if (words.length === 0) {
    // A general question: the same number of lines from each meeting, spread over it, so the newest meeting does not take them all.
    const share = Math.max(1, Math.floor(ASK_LINES_MAX / meetingIds.length));
    return { lines: perMeeting.flatMap((hits) => (hits.length <= share ? hits : Array.from({ length: share }, (_, i) => hits[Math.floor((i * hits.length) / share)] as MeetingSearchHit))), cut };
  }
  // With words: the lines holding most of them first across the meetings (a tie goes to the newer meeting, then the earlier line), then handed over meeting by meeting.
  const order = new Map(meetingIds.map((id, index) => [id, index] as const));
  const picked = pickLines(perMeeting.flat(), words);
  return { lines: picked.sort((a, b) => (order.get(a.meetingId) ?? 0) - (order.get(b.meetingId) ?? 0) || a.startSeconds - b.startSeconds), cut };
}

// The lines a question's search finds, as the member reads them: a sensitive read (the question is hashed into its audit row, never kept), run when the member asks.
export const askLines = defineQuery({
  name: 'meetings.ask.lines',
  input: zAskInput,
  access: ROLES,
  sensitive: true,
  // The record the read is about, ids only (never the question): the meeting, or the customer asked about (#5980): a party, a deal, or for an Inbox thread the conversation (the party of a thread is found
  // later, on the server, and is not an input). The types are the entities their own modules declare.
  target: (input) => (input.meetingId ? { type: 'meetings.meeting', id: input.meetingId } : input.target ? { type: ASK_TARGET_ENTITY[input.target.kind], id: input.target.targetId } : null),
  handler: async (ctx, input): Promise<AskLines> => {
    userOf(ctx.actor);
    const words = askKeywords(input.question);
    // One meeting asked about (#4815): the same lines rules, limited to that meeting.
    if (input.meetingId) return zAskLines.parse({ lines: await linesOfMeeting(ctx.trx, ctx.orgId, input.meetingId, words) });
    // One customer asked about (#5980): the meetings linked to that party or deal that the caller reads, under the same reader rule.
    if (input.target) {
      const read = await linesOfTarget(ctx.trx, ctx.orgId, input.target, words, input.window);
      return zAskLines.parse({ lines: read.lines, ...(read.cut ? { cut: true } : {}) });
    }
    const queries = askQueries(words);
    // A window (#9236, A3e) keeps only the lines of meetings that started on or after its first Vietnam day. The first pass (all the words) pages deeper into the same search (newest first, up to its reach of 200
    // hits) until a hit older than the window shows or the reach is used up, and only the hits inside the window go on. A later pass (a few words, only a few lines of each) reads the same first page as before and
    // keeps its hits inside the window, so it stays as small as it was. No window (or `all`) reads the first page of each pass, as before.
    const firstDay = askWindowStartDay(input.window, vnDay(new Date()));
    const startMs = firstDay === null ? null : Date.parse(vnDayStart(firstDay));
    let cut = false;
    const found = new Map<string, MeetingSearchHit>();
    for (const [index, q] of queries.entries()) {
      // The first pass takes up to the most lines; a later pass only adds while there is room, and only a few lines of a common word.
      if (index > 0 && found.size >= ASK_LINES_MAX) break;
      let hits: ReadonlyArray<MeetingSearchHit>;
      if (startMs !== null && index === 0) {
        const paged = await pageWithinWindow((offset) => findSearchHits(ctx.trx, ctx.orgId, q, WINDOW_PAGE, offset), startMs);
        hits = paged.hits;
        cut = paged.cut;
      } else {
        hits = (await findSearchHits(ctx.trx, ctx.orgId, q, index === 0 ? ASK_LINES_MAX : SINGLE_PASS_LINES, 0)).hits;
        if (startMs !== null) hits = hits.filter((hit) => Date.parse(hit.heldAt) >= startMs);
      }
      for (const hit of hits) if (!found.has(hit.segmentId)) found.set(hit.segmentId, hit);
    }
    return zAskLines.parse({ lines: pickLines([...found.values()], words), ...(cut ? { cut: true } : {}) });
  },
});

// Why Vy may not be used now by this member in the meetings module, or null: the deployment's switch (`off`), the member's right to work with Vy (`forbidden`), a kill switch of the org, the module or the
// operator (`paused`), a spent budget of the org or the module (`budget`). Shared by the status of every Vy box of Meetings; the kernel's run.start decides again at the click.
export async function vyReason(ctx: { trx: QueryContext['trx']; orgId: string }): Promise<AskStatus['reason']> {
  let reason: AskStatus['reason'] = null;
  if (!isSummaryEnabled()) reason = 'off';
  else {
    const allowed = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
    if (allowed.rows[0]?.ok !== true) reason = 'forbidden';
    else {
      const stopped = await sql<{ stopped: boolean }>`
        SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${MODULE}))) AS stopped`.execute(ctx.trx);
      if (stopped.rows[0]?.stopped === true) reason = 'paused';
      else {
        const spent = await sql<{ spent: boolean }>`SELECT ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${MODULE}, NULL::uuid) AS spent`.execute(ctx.trx);
        if (spent.rows[0]?.spent === true) reason = 'budget';
      }
    }
  }
  return reason;
}

// Whether Vy may be asked now (the box): the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the
// org or the module. The kernel's run.start decides again at the click (and adds the member's own Vy), so this is the answer for the box, not the gate. The expected cost is added by the route, which
// knows the prices; the amount left is not here (only an owner or an admin reads the budgets).
export const askStatus = defineQuery({
  name: 'meetings.ask.status',
  input: zAskEmpty,
  access: ROLES,
  handler: async (ctx): Promise<AskStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zAskStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for a question: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and
// the budget, makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.ask' and an id no screen sees): a question has no one meeting. Nothing is read or sent here, and the
// run's result row will hold counts only (the route stores them), never the question or the answer.
export const askStart = defineCommand({
  name: 'meetings.ask.start',
  input: zAskEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('ASK_OFF', 422, 'Asking Vy about meetings is not turned on here');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: ASK_FEATURE, subjectType: ASK_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const askRunCommands = [askStart];
export const askRunQueries = [askLines, askStatus];
