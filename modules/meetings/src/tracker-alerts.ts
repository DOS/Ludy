// SPDX-License-Identifier: AGPL-3.0-only
// Alerts when a tracked keyword comes up in the transcript of a new meeting (#4873, builds on the keyword trackers of #4818). The contract is packages/kernel-contract/src/meeting-tracker-alerts.ts.
//
// meetings.tracker.alert_set     a member turns their own alert on or off (off by default: no row, no alert); never another member's
// meetings.tracker.alert_get     whether the caller's alert is on
// meetings.tracker.alert         the recorder's publish, emitted by meetings.result.publish (emitTrackerAlert below) in the same transaction: the meeting's id only, no text
// meetings.tracker.alert_notice  the worker's dispatch of that event, in the system's context (the API's role cannot write a notification for a person). No text of the transcript ever reaches the worker (ADR-0047,
//                                the invariant that no meetings definer returns meeting text): the worker-only definer ludy_meetings.tracker_alert_hits COUNTS the org's tracked words over the published lines inside
//                                the database (the Trackers card's counting, written in SQL and held to the same counts by a test) and returns only term ids and numbers; ludy_meetings.tracker_alert_recipients
//                                returns, a page at a time, the opted-in members who read the meeting NOW (the reader rule is decided per recipient in the database, an owner or an admin has no extra right) and
//                                the language each chose for their mail. One notice per member and meeting is written (key `tracker:<meeting>`, so a second publish or a replay tells nobody twice). The notice holds
//                                the ids of the words and their counts and nothing else: no word, no title, no text; the app writes the words from the live term list. A mail with a fixed line and the link is queued,
//                                in the member's own language, only when the in-app notice was written, so the one switch of the notification settings (kind meetings.tracker_alert) covers the in-app line, the
//                                mail and the push. The audit row of a run holds the event id and the meeting id and nothing else, the same whether a word was found or not: the audit log is read by an owner or admin who may
//                                not be a reader of the meeting, and a count would tell them whether a word is in it. No model call.
import { sql } from 'kysely';
import { createMailMessage, notifyMembers, outboxEvent } from '@ludy/kernel';
import {
  TRACKER_ALERT_EVENT,
  TRACKER_ALERT_KIND,
  TRACKER_ALERT_MAIL_SOURCE,
  TRACKER_ALERT_MAIL_TEMPLATE,
  TRACKER_ALERT_TERMS_MAX,
  encodeTrackerAlertTerms,
  zTrackerAlertDispatch,
  zTrackerAlertEvent,
  zTrackerAlertGet,
  zTrackerAlertMail,
  zTrackerAlertSet,
  type TrackerAlertState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { lockFollowup } from './followup-erase.ts';
import { ROLES, userOf } from './transcript.ts';

// Members read a page at a time: the definer returns at most this many a call, and the dispatch asks again after the last one until a page comes back short (bounded at TRACKER_ALERT_MAX_PAGES).
export const TRACKER_ALERT_PAGE = 500;
export const TRACKER_ALERT_MAX_PAGES = 200;

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const ORG_NAME_MAX = 200;

const SUBJECT = { vi: 'Từ khóa bạn theo dõi có trong bản ghi một cuộc họp mới', en: 'A word you track is in the transcript of a new meeting' } as const;

export const trackerAlertSet = defineCommand({
  name: 'meetings.tracker.alert_set',
  input: zTrackerAlertSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input): Promise<TrackerAlertState> => {
    const userId = userOf(ctx.actor);
    // Serialize concurrent toggles and language switches by the same member so DELETE/INSERT cannot interleave.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.tracker_alert:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);
    // A row is added or removed, never edited (no UPDATE for a login role): turning it on again replaces the row, so the language of the mail is the one chosen last.
    await ctx.trx.deleteFrom('ludy_meetings.tracker_alert').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).execute();
    if (input.on) {
      await ctx.trx
        .insertInto('ludy_meetings.tracker_alert')
        .values({ org_id: ctx.orgId, user_id: userId, language: input.language })
        .onConflict((oc) => oc.columns(['org_id', 'user_id']).doNothing())
        .execute();
    }
    // A flag only: no id of a person beyond the actor the audit row already names.
    ctx.audit({ on: input.on });
    return { on: input.on };
  },
});

export const trackerAlertGet = defineQuery({
  name: 'meetings.tracker.alert_get',
  input: zTrackerAlertGet,
  access: ROLES,
  handler: async (ctx): Promise<TrackerAlertState> => {
    const userId = userOf(ctx.actor);
    const row = await ctx.trx.selectFrom('ludy_meetings.tracker_alert').select('id').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
    return { on: row !== undefined };
  },
});

// Called by meetings.result.publish when a call published a summary: stores the event with the meeting's id in the same transaction. Nobody is chosen here (the caller cannot read who opted in).
export async function emitTrackerAlert(ctx: CommandContext, meetingId: string): Promise<void> {
  const row = await ctx.trx.selectFrom('ludy_meetings.meeting').select('id').where('org_id', '=', ctx.orgId).where('id', '=', meetingId).executeTakeFirst();
  if (!row) return;
  // The event type is a literal, as the job-egress analysis reads emits (the test below pins it to TRACKER_ALERT_EVENT).
  await ctx.emit('meetings.tracker.alert', zTrackerAlertEvent.parse({ meetingId }));
}

// What the counting definer returned (a term id and a number each), the busiest words first (ties by id), at most TRACKER_ALERT_TERMS_MAX.
export function topTrackerHits(rows: ReadonlyArray<{ term_id: string; hits: number }>): Array<{ termId: string; count: number }> {
  const byTerm = new Map<string, number>();
  for (const r of rows) {
    if (!Number.isFinite(r.hits) || r.hits <= 0) continue;
    const prev = byTerm.get(r.term_id);
    if (prev === undefined || r.hits > prev) byTerm.set(r.term_id, r.hits);
  }
  return Array.from(byTerm, ([termId, count]) => ({ termId, count }))
    .sort((a, b) => b.count - a.count || (a.termId < b.termId ? -1 : a.termId > b.termId ? 1 : 0))
    .slice(0, TRACKER_ALERT_TERMS_MAX);
}

function clampCodePoints(value: string, limit: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out.trimEnd();
}

// Truncates org display name by whole Unicode code points (never splitting a surrogate pair and dropping any lone surrogates)
// while keeping the UTF-16 length within max so zTrackerAlertMail.shape.org (.max(200)) always accepts it.
export function truncateOrgName(name: string, slug: string, max: number = ORG_NAME_MAX): string {
  const limit = max > 0 ? Math.floor(max) : 0;
  if (limit === 0) return '';
  const primary = name.replace(LONE_SURROGATE_RE, '').trim();
  if (primary.length > 0) {
    const clamped = clampCodePoints(primary, limit);
    if (clamped.length > 0) return clamped;
  }
  const fallback = slug.replace(LONE_SURROGATE_RE, '').trim();
  return clampCodePoints(fallback, limit);
}

// Computes the next pagination cursor, returning null when the page is short or the cursor fails to advance.
export function nextTrackerAlertCursor(
  after: string | null,
  page: ReadonlyArray<{ user_id: string }>,
  pageSize: number = TRACKER_ALERT_PAGE,
): string | null {
  if (pageSize <= 0 || page.length < pageSize) return null;
  const nextAfter = page[page.length - 1]?.user_id ?? null;
  if (nextAfter === null || nextAfter === after) return null;
  if (after !== null && nextAfter.toLowerCase() <= after.toLowerCase()) return null;
  return nextAfter;
}

// Batched equivalent of uploaderEntity for one recipient page: preserves the exact CASE semantics (owners, admins,
// and members with an org-wide role assignment resolve to null; branch-scoped members resolve to their default or first entity).
async function recipientEntities(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userIds: readonly string[]): Promise<Map<string, string | null>> {
  const entities = new Map<string, string | null>();
  if (userIds.length === 0) return entities;
  const { rows } = await sql<{ user_id: string; entity: string | null }>`
    SELECT m.user_id,
      CASE
        WHEN m.role IN ('owner', 'admin') THEN NULL
        WHEN EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id AND a.legal_entity_id IS NULL) THEN NULL
        ELSE (
          SELECT a.legal_entity_id FROM ludy_kernel.role_assignment a
          LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = a.org_id AND e.id = a.legal_entity_id
          WHERE a.org_id = m.org_id AND a.user_id = m.user_id
          ORDER BY e.is_default DESC NULLS LAST, a.legal_entity_id
          LIMIT 1)
      END AS entity
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ${ctx.orgId} AND m.user_id = ANY(${userIds}::uuid[])`.execute(ctx.trx);
  for (const row of rows) entities.set(row.user_id, row.entity);
  return entities;
}

export const trackerAlertNotice = defineCommand({
  name: 'meetings.tracker.alert_notice',
  input: zTrackerAlertDispatch,
  // A mail is queued (an effect outside Ludy), so the command is R2 as the minutes-ready notice is; it runs only in the system's context.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ notified: number; mailed: number }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới báo từ khóa theo dõi');
    // The event is read again here, never taken from the job.
    const event = await outboxEvent(ctx, input.eventId);
    if (!event || event.type !== TRACKER_ALERT_EVENT) return { notified: 0, mailed: 0 };
    const parsed = zTrackerAlertEvent.safeParse(event.payload);
    if (!parsed.success) return { notified: 0, mailed: 0 };
    const published = parsed.data;
    // The lock of the meeting's text copies (followup-erase.ts, #5012): a delete or erase running at the same moment either finishes first (the count below is then zero and no mail is queued) or waits for
    // this run, whose mails it then drops, so no alert mail outlives its meeting with the count in its payload. Held to the end of the transaction.
    await lockFollowup(ctx, published.meetingId);
    // The words are counted inside the database over the published lines; only term ids and numbers come back (nothing of the transcript reaches the worker). Nothing to count, nobody to ask.
    const counted = await sql<{ term_id: string; hits: number }>`SELECT term_id, hits FROM ludy_meetings.tracker_alert_hits(${ctx.orgId}::uuid, ${published.meetingId}::uuid, ${ctx.now}::timestamptz)`.execute(ctx.trx);
    const hits = topTrackerHits(counted.rows);
    if (hits.length === 0) {
      // The same detail as the run with hits (below): an owner or admin who is not a reader of the meeting reads the audit log, and a count here would tell them whether a word is in a meeting they may not read.
      ctx.audit({ eventId: input.eventId, meetingId: published.meetingId });
      return { notified: 0, mailed: 0 };
    }
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['slug', 'name']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (!org) {
      ctx.audit({ eventId: input.eventId, meetingId: published.meetingId });
      return { notified: 0, mailed: 0 };
    }
    const orgName = truncateOrgName(org.name, org.slug);
    const detail = encodeTrackerAlertTerms(hits);
    let notified = 0;
    let mailed = 0;
    let after: string | null = null;
    // Every recipient, a page at a time (the definer returns at most TRACKER_ALERT_PAGE a call, in id order): bounded by TRACKER_ALERT_MAX_PAGES and a strict cursor-progress guard.
    for (let pages = 0; pages < TRACKER_ALERT_MAX_PAGES; pages += 1) {
      const page: { rows: Array<{ user_id: string; english: boolean }> } = await sql<{ user_id: string; english: boolean }>`SELECT user_id, english FROM ludy_meetings.tracker_alert_recipients(${ctx.orgId}::uuid, ${published.meetingId}::uuid, ${ctx.now}::timestamptz, ${after}::uuid, ${TRACKER_ALERT_PAGE}::integer)`.execute(ctx.trx);
      if (page.rows.length === 0) break;
      const pageUserIds = page.rows.map((r) => r.user_id);
      const entities = await recipientEntities(ctx, pageUserIds);
      const told: string[] = [];
      for (const { user_id: userId } of page.rows) {
        const sent = await notifyMembers(ctx, {
          kind: TRACKER_ALERT_KIND,
          users: [userId],
          key: `tracker:${published.meetingId}`,
          subject: { type: 'meetings.meeting', id: published.meetingId },
          detail,
          eventId: input.eventId,
          legalEntityId: entities.get(userId) ?? null,
        });
        if (sent > 0) {
          notified += sent;
          told.push(userId);
        }
      }
      // The address of each member told, while they are a member with an account that is not disabled (the worker's member_emails: no name, no other account column); in the language each chose.
      if (told.length > 0) {
        const english = new Set(page.rows.filter((r) => r.english).map((r) => r.user_id));
        const emails = await sql<{ user_id: string; email: string | null }>`SELECT user_id, email FROM ludy_kernel.member_emails(${told}::uuid[])`.execute(ctx.trx);
        for (const row of emails.rows) {
          if (!row.email) continue;
          const lang = english.has(row.user_id) ? 'en' : 'vi';
          const mail = await createMailMessage(ctx, {
            stream: 'transactional',
            source: TRACKER_ALERT_MAIL_SOURCE,
            sourceId: published.meetingId,
            templateKey: TRACKER_ALERT_MAIL_TEMPLATE,
            to: row.email,
            subject: SUBJECT[lang],
            payload: zTrackerAlertMail.parse({ lang, org: orgName, words: hits.length, path: `/${org.slug}/meetings/${published.meetingId}` }),
            status: 'queued',
          });
          if (mail.status === 'queued') mailed += 1;
        }
      }
      const nextAfter = nextTrackerAlertCursor(after, page.rows, TRACKER_ALERT_PAGE);
      if (nextAfter === null) break;
      after = nextAfter;
    }
    // The event and the meeting only, the same two ids whatever was found: no word, no address and no count, since the audit log is read by an owner or admin who may not be a reader of the meeting.
    ctx.audit({ eventId: input.eventId, meetingId: published.meetingId });
    return { notified, mailed };
  },
});

export const trackerAlertCommands = [trackerAlertSet, trackerAlertNotice];
export const trackerAlertQueries = [trackerAlertGet];
