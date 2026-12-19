// SPDX-License-Identifier: AGPL-3.0-only
// This week's decisions and what is still open, across the meetings a member reads, the module's side (#3949, plan docs/plan/meetings.md §1 "the weekly job"). It reads no private Vy result row: the facts are read
// by code in the member's own transaction, and the start of a recap is the member's own click.
//
// meetings.digest.facts   the meetings the caller reads that started in the last 7, 14 or 30 Vietnam calendar days, today included (row security: a meeting the caller does not read is not there; a meeting past its text date is gone from its
//                         day), each with its PUBLISHED decisions (never a draft) and its still-open published action items, through the same open-items read as the series (#3542). Newest meeting first, at
//                         most 30 decisions and 30 items in all, and the answer says when it cut. Nothing is stored. With no decision and no open item the answer says `empty`.
// meetings.digest.status  whether Vy may write the few sentences now (the same switches as asking across meetings); the facts above work with AI off.
// meetings.digest.start   starts the member's own Vy run for one recap (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks of its sentences and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meetings-digest.ts).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  DIGEST_DECISIONS_MAX,
  DIGEST_ITEMS_MAX,
  DIGEST_MEETINGS_MAX,
  SERIES_TASK_STATUSES,
  zAskStarted,
  zBriefEmpty,
  zDigestAsk,
  zDigestFacts,
  zDigestStatus,
  type DigestFacts,
  type DigestMeeting,
  type DigestStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { clockNow } from './share-check.ts';
import { dayAfter, vnDay, vnDayStart } from './retention.ts';
import { openItemsOfBatch } from './series.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const DIGEST_FEATURE = 'meetings.digest';

// The scan is bounded: at most DIGEST_SCAN_BATCHES_MAX batches of DIGEST_SCAN_BATCH candidate meetings, and at most DIGEST_RESULTS_MAX published result rows read per batch.
const DIGEST_SCAN_BATCH = DIGEST_MEETINGS_MAX + 1;
const DIGEST_SCAN_BATCHES_MAX = 6;
const DIGEST_RESULTS_MAX = 500;

// The decisions that are text with something in it after the JS trim (a BOM or a no-break space is dropped here), whatever the stored JSON is.
export function cleanDigestDecisions(value: unknown): string[] {
  return Array.isArray(value) ? (value as unknown[]).filter((d): d is string => typeof d === 'string' && d.trim() !== '') : [];
}

export const digestFacts = defineQuery({
  name: 'meetings.digest.facts',
  input: zDigestAsk,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<DigestFacts> => {
    userOf(ctx.actor);
    // The window is Vietnam calendar days, as the card's date is: "7 days" is today and the 6 days before it, from the start of that day, so a meeting at 08:00 last Friday is still there on Friday afternoon (#7313).
    // The kernel's own clock (ctx.now) drives the window and the text date, so a replayed or tested call reads the same days (#10502).
    const now = clockNow(ctx);
    const since = new Date(vnDayStart(dayAfter(now, -(input.days - 1))));
    const today = vnDay(now);
    // A meeting with no start (imported, a manual note) is dated by when it was made, as the series and the template suggestion date it.
    const at = sql<Date>`coalesce(m.started_at, m.created_at)`;
    const atText = sql<string>`coalesce(m.started_at, m.created_at)::text`;
    // The meetings the caller reads (row security), not yet past their text date, that have something to show (a published decision, or a published item still open: the same rules the facts below keep), newest first.
    // The scan runs in bounded keyset batches (effective date desc, id asc) and keeps a meeting only when, after the same trim the facts use, it shows a decision or an open item: a meeting whose decisions are only
    // invisible white space (a BOM, a no-break space: SQL's [:space:] does not match them, JS trim does) takes no place and does not flip `cut`. One more than the limit is kept, to know whether the limit cut.
    const kept: { id: string; title: string; at: Date | string; decisions: string[]; items: DigestMeeting['items'] }[] = [];
    let cursor: { at: string; id: string } | null = null;
    let scanCut = false;
    for (let batch = 0; batch < DIGEST_SCAN_BATCHES_MAX && kept.length <= DIGEST_MEETINGS_MAX; batch += 1) {
      let q = ctx.trx
        .selectFrom('ludy_meetings.meeting as m')
        .select(['m.id', 'm.title', at.as('at'), atText.as('at_text')])
        .where('m.org_id', '=', ctx.orgId)
        .where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${since}`)
        .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]));
      if (cursor) {
        const c: { at: string; id: string } = cursor;
        q = q.where(sql<boolean>`(coalesce(m.started_at, m.created_at) < ${c.at}::timestamptz OR (coalesce(m.started_at, m.created_at) = ${c.at}::timestamptz AND m.id > ${c.id}::uuid))`);
      }
      const rows = await q
        .where((eb) =>
          eb.or([
            eb.exists(
              eb
                .selectFrom('ludy_meetings.meeting_result as r')
                .select('r.id')
                .whereRef('r.org_id', '=', 'm.org_id')
                .whereRef('r.meeting_id', '=', 'm.id')
                .where('r.stage', '=', 'published')
                // At least one decision that is text with something in it. A decisions value that is not an array is skipped (jsonb_array_elements would raise 22023); JS then trims what SQL let through.
                .where(sql<boolean>`pg_catalog.jsonb_typeof(r.decisions) = 'array' AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(v) WHERE pg_catalog.jsonb_typeof(d.v) = 'string' AND (d.v #>> '{}') ~ '[^[:space:]]')`),
            ),
            eb.exists(
              eb
                .selectFrom('ludy_meetings.action_item as a')
                // The task an accepted item is with, read in the caller's own context as openItemsOfBatch does: no visible task, or one still in play, leaves the item open.
                .leftJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'a.org_id').onRef('t.id', '=', 'a.task_id'))
                .select('a.id')
                .whereRef('a.org_id', '=', 'm.org_id')
                .whereRef('a.meeting_id', '=', 'm.id')
                .where('a.stage', '=', 'published')
                .where('a.status', '<>', 'dismissed')
                .where((eb2) => eb2.or([eb2('t.status', 'is', null), eb2('t.status', 'in', [...SERIES_TASK_STATUSES])])),
            ),
          ]),
        )
        .orderBy(at, 'desc')
        .orderBy('m.id')
        .limit(DIGEST_SCAN_BATCH)
        .execute();
      if (rows.length === 0) break;
      const ids = rows.map((m) => m.id);
      // Published decisions only, read under the caller's own row security (a published result is read by the readers of its meeting). Ordered and bounded.
      const results = await ctx.trx
        .selectFrom('ludy_meetings.meeting_result')
        .select(['meeting_id', 'decisions'])
        .where('org_id', '=', ctx.orgId)
        .where('stage', '=', 'published')
        .where('meeting_id', 'in', ids)
        .orderBy('meeting_id')
        .orderBy('id')
        .limit(DIGEST_RESULTS_MAX)
        .execute();
      const decisionsOf = new Map<string, string[]>();
      for (const r of results) decisionsOf.set(r.meeting_id, [...(decisionsOf.get(r.meeting_id) ?? []), ...cleanDigestDecisions(r.decisions)]);
      const openByMeeting = await openItemsOfBatch(ctx.trx, ctx.orgId, ids);
      for (const m of rows) {
        const decisions = decisionsOf.get(m.id) ?? [];
        const items = openByMeeting.get(m.id) ?? [];
        if (decisions.length === 0 && items.length === 0) continue;
        kept.push({ id: m.id, title: m.title, at: m.at, decisions, items });
        if (kept.length > DIGEST_MEETINGS_MAX) break;
      }
      const last = rows[rows.length - 1]!;
      cursor = { at: last.at_text, id: last.id };
      // A full batch at the last pass leaves meetings unread: that is a cut too.
      if (rows.length < DIGEST_SCAN_BATCH) break;
      if (batch === DIGEST_SCAN_BATCHES_MAX - 1 && kept.length <= DIGEST_MEETINGS_MAX) scanCut = true;
    }
    const meetings = kept.slice(0, DIGEST_MEETINGS_MAX);
    if (meetings.length === 0) return zDigestFacts.parse({ days: input.days, meetings: [], cut: scanCut, empty: true });
    const out: DigestMeeting[] = [];
    let decisionsLeft = DIGEST_DECISIONS_MAX;
    let itemsLeft = DIGEST_ITEMS_MAX;
    // Meetings left unread because of the limit are a cut too.
    let cut = kept.length > DIGEST_MEETINGS_MAX || scanCut;
    for (const meeting of meetings) {
      const decisions = meeting.decisions.slice(0, decisionsLeft);
      const items = meeting.items.slice(0, itemsLeft);
      if (decisions.length < meeting.decisions.length || items.length < meeting.items.length) cut = true;
      decisionsLeft -= decisions.length;
      itemsLeft -= items.length;
      if (decisions.length > 0 || items.length > 0) out.push({ meetingId: meeting.id, title: meeting.title, startedAt: new Date(meeting.at).toISOString(), decisions, items });
    }
    return zDigestFacts.parse({ days: input.days, meetings: out, cut, empty: out.length === 0 });
  },
});

// Whether Vy may write the sentences now: the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the org or the
// module. The kernel's run.start decides again at the click, so this is the answer for the button, not the gate. The expected cost is added by the route, which knows the prices.
export const digestStatus = defineQuery({
  name: 'meetings.digest.status',
  input: zBriefEmpty,
  access: ROLES,
  handler: async (ctx): Promise<DigestStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zDigestStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for one recap: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget,
// makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.digest' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts only (the route
// stores them), never a decision or a sentence.
export const digestStart = defineCommand({
  name: 'meetings.digest.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('DIGEST_OFF', 422, 'Vy writing the weekly recap is not turned on here');
    // One recap start at a time per member: a double click or a second tab waits here, so two metered runs are not started at once (#10502).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.digest.start:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}`}, 0))`.execute(ctx.trx);
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: DIGEST_FEATURE, subjectType: DIGEST_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const digestCommands = [digestStart];
export const digestQueries = [digestFacts, digestStatus];
