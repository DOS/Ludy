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
  followupClean,
  zAskStarted,
  zBriefEmpty,
  zDigestAsk,
  zDigestFacts,
  zDigestStatus,
  type DigestFacts,
  type DigestMeeting,
  type DigestStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { dayAfter, vnDay, vnDayStart } from './retention.ts';
import { openItemsOfBatch } from './series.ts';
import { ROLES, clockNow } from './transcript.ts';

export { clockNow };

export const DIGEST_FEATURE = 'meetings.digest';
export const DIGEST_START_LOCK_PREFIX = 'meetings.digest.start';
/** Maximum JSONB decision entries scanned per meeting so pathological arrays stay bounded. */
export const DIGEST_DECISIONS_SCAN_MAX = DIGEST_DECISIONS_MAX * 4;

/** Require a direct authenticated user actor, rejecting system/agent actors and delegated MCP grants. */
function directUserOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  const userId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  if (userId === '') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  return userId;
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.digest.start` calls per (org, user). */
export function digestStartLockKey(orgId: string, userId: string): string {
  return `${DIGEST_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
}

async function lockDigestStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = digestStartLockKey(orgId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Maps a non-null `vyReason(ctx)` refusal to the digest DomainError code and HTTP status (fail closed). */
export function assertDigestVyAllowed(reason: DigestStatus['reason']): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('DIGEST_OFF', 422, 'Vy writing the weekly recap is not turned on here');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('DIGEST_OFF', 422, 'Vy writing the weekly recap is not turned on here');
}

/** Strips lone surrogates, controls, newlines, BiDi/zero-width invisibles, and outer whitespace from a decision entry. */
export function sanitizeDigestDecision(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return followupClean(raw, true);
}

/** Extracts cleaned, non-empty decisions from a meeting's JSONB array, bounding both scanned entries and kept items. */
export function extractDigestDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const scanLimit = Math.min(raw.length, DIGEST_DECISIONS_SCAN_MAX);
  // Keep at most DIGEST_DECISIONS_MAX + 1 valid decisions per meeting so digestFacts can still detect `cut`.
  const keepLimit = DIGEST_DECISIONS_MAX + 1;
  const out: string[] = [];
  for (let i = 0; i < scanLimit; i += 1) {
    const cleaned = sanitizeDigestDecision(raw[i]);
    if (cleaned === '') continue;
    out.push(cleaned);
    if (out.length >= keepLimit) break;
  }
  return out;
}

/** Converts a DB `started_at` value into a finite ISO 8601 string, falling back to `fallback` so corrupt values never throw RangeError. */
export function safeStartedAtIso(raw: unknown, fallback: Date): string {
  if (raw instanceof Date) {
    if (Number.isFinite(raw.getTime())) return raw.toISOString();
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  return Number.isFinite(fallback.getTime()) ? fallback.toISOString() : new Date(0).toISOString();
}

export const digestFacts = defineQuery({
  name: 'meetings.digest.facts',
  input: zDigestAsk,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<DigestFacts> => {
    directUserOf(ctx.actor);
    // The window is Vietnam calendar days, as the card's date is: "7 days" is today and the 6 days before it, from the start of that day, so a meeting at 08:00 last Friday is still there on Friday afternoon (#7313).
    const now = clockNow(ctx);
    const since = new Date(vnDayStart(dayAfter(now, -(input.days - 1))));
    // The meetings the caller reads (row security), not yet past their text date, that have something to show (a published decision, or a published item still open: the same rules the facts below keep), newest first.
    // A meeting whose published result holds no decision, or whose items are all finished, takes no place: the limit counts the meetings that can show something, so older meetings with a decision are not pushed out
    // by minutes-only ones. A meeting with only a draft, or still being recorded, takes none either. One more than the limit is read, to know whether the limit cut.
    const readable = await ctx.trx
      .selectFrom('ludy_meetings.meeting as m')
      .select(['m.id', 'm.title', 'm.started_at'])
      .where('m.org_id', '=', ctx.orgId)
      .where('m.started_at', '>=', since)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(now))]))
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('ludy_meetings.meeting_result as r')
              .select('r.id')
              .whereRef('r.org_id', '=', 'm.org_id')
              .whereRef('r.meeting_id', '=', 'm.id')
              .where('r.stage', '=', 'published')
              // At least one decision that is text with something in it (the facts drop a blank one: any white space only, as the weekly notice's count reads it).
              .where(sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(v) WHERE pg_catalog.jsonb_typeof(d.v) = 'string' AND (d.v #>> '{}') ~ '[^[:space:]]')`),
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
      .orderBy('m.started_at', 'desc')
      .orderBy('m.id')
      .limit(DIGEST_MEETINGS_MAX + 1)
      .execute();
    const meetings = readable.slice(0, DIGEST_MEETINGS_MAX);
    if (meetings.length === 0) return zDigestFacts.parse({ days: input.days, meetings: [], cut: false, empty: true });
    const ids = meetings.map((m) => m.id);
    // Published decisions only, read under the caller's own row security (a published result is read by the readers of its meeting).
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .orderBy('meeting_id')
      .orderBy('id')
      .limit(DIGEST_MEETINGS_MAX)
      .execute();
    const decisionsOf = new Map<string, string[]>();
    for (const r of results) {
      const cleaned = extractDigestDecisions(r.decisions);
      if (cleaned.length > 0) decisionsOf.set(r.meeting_id, cleaned);
    }
    const openByMeeting = await openItemsOfBatch(ctx.trx, ctx.orgId, ids);
    const out: DigestMeeting[] = [];
    let decisionsLeft = DIGEST_DECISIONS_MAX;
    let itemsLeft = DIGEST_ITEMS_MAX;
    // Meetings left unread because of the limit are a cut too.
    let cut = readable.length > DIGEST_MEETINGS_MAX;
    for (const meeting of meetings) {
      const allDecisions = decisionsOf.get(meeting.id) ?? [];
      const allItems = openByMeeting.get(meeting.id) ?? [];
      if (allDecisions.length === 0 && allItems.length === 0) continue;
      const decisions = allDecisions.slice(0, decisionsLeft);
      const items = allItems.slice(0, itemsLeft);
      if (decisions.length < allDecisions.length || items.length < allItems.length) cut = true;
      decisionsLeft -= decisions.length;
      itemsLeft -= items.length;
      if (decisions.length > 0 || items.length > 0) {
        out.push({ meetingId: meeting.id, title: meeting.title, startedAt: safeStartedAtIso(meeting.started_at, now), decisions, items });
      }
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
    directUserOf(ctx.actor);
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
    const userId = directUserOf(ctx.actor);
    // Reject off/forbidden/paused/spent callers before taking the advisory lock so blocked calls never contend on locks.
    assertDigestVyAllowed(await vyReason(ctx));
    await lockDigestStart(ctx.trx, ctx.orgId, userId);
    // Re-check under the advisory lock so a kill switch, permission change, or budget exhaustion while waiting cannot start a run.
    assertDigestVyAllowed(await vyReason(ctx));
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: DIGEST_FEATURE, subjectType: DIGEST_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const digestCommands = [digestStart];
export const digestQueries = [digestFacts, digestStatus];
