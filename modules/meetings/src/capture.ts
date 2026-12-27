// SPDX-License-Identifier: AGPL-3.0-only
// One meeting, one live capture (ADR-0055 slice 1, issue #4123). When a client starts to record a call (the browser extension, or the app's recorder), meetings.meeting.create opens a capture here, in the same
// transaction as the meeting, and a second open capture of the same call is refused: 409 CAPTURE_ALREADY_RUNNING, saying to an attendee which kind of client holds the call and since when (to anyone else, nothing more than the refusal), never a person and never the other
// meeting, and the refusal rolls the meeting back, so a refused start leaves nothing. "The same call" is the member's own calendar event or a meeting key (a hash of the org, the platform and the platform's
// meeting id, read from a join address that is never stored); a capture that names neither conflicts with no other call, but one recorder is in one call at a time (ADR-0055 section 3.1 items 3 and 4, #5825, #5830, #5917): a start of any kind (extension, app or desktop), named or not, is refused while the same recorder has another live capture, and the refusal says `own` when it is the recorder's own. A desktop start names a calendar event only after the person confirmed one of the recorder's near events (meetings.capture.suggest lists them; the server refuses any other id with CAPTURE_EVENT_NOT_NEAR; meetings.capture.detach_event takes a wrong one off). The rule lives in the database (ludy_meetings.capture_open and its unique indexes over open rows): code
// here reads what the client says of its call, asks the definer, and turns its answer into the refusal.
//
// A capture is kept alive by the client's heartbeat (meetings.capture.heartbeat, every 30 seconds) and is over when it has not been heard from for 90 seconds, which the next start of the same call reads: no job
// runs for it. It also ends when its media reaches the server or the recording is reported stopped (endCapture, called where the meeting's end time is set). The rule never destroys a recording: a client whose
// capture was lost keeps recording and uploading, and its next heartbeat takes the call back when nothing else holds it. No model is called here.
import { sql } from 'kysely';
import { captureCallKey } from '@ludy/kernel';
import {
  CAPTURE_EVENT_AHEAD_MINUTES,
  CAPTURE_EVENT_MAX_HOURS,
  CAPTURE_SUGGEST_MINUTES,
  captureCallOf,
  zCaptureDetached,
  zCaptureHeartbeat,
  zCaptureHeartbeatDone,
  zCaptureSuggest,
  zCaptureDetachEvent,
  zCaptureSuggestInput,
  AGENDA_NEXT_MAX,
  type CaptureEndedReason,
  type CaptureDetached,
  type CaptureHeartbeatDone,
  type CaptureSuggest,
  type CaptureKind,
  type CaptureRunning,
  type CaptureStart,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import type { MemberRole } from '@ludy/db';
import { lockMeetingMedia } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { clockNow, stripUnsafeUnicode } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');
const EVENT_TITLE_MAX = 200;
// The longest DNS name; a longer host is no real call address.
const HOST_MAX_LENGTH = 253;
const HAS_LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

interface CaptureMeetingRow {
  recorder_user_id: string;
  extension_token_id: string | null;
  text_day: string | null;
}

function canonicalUuid(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function isTextRetentionExpired(textDay: string | null, now: Date): boolean {
  return textDay !== null && dayText(textDay) <= vnDay(now);
}

/** Parses a Date or ISO timestamp string within 4-digit ISO years (0001..9999), returning null for invalid or out-of-range values. */
export function parseValidTimestamp(value: unknown): Date | null {
  if (value instanceof Date) {
    try {
      const ms = value.getTime();
      return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? value : null;
    } catch {
      return null;
    }
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const parsed = new Date(trimmed);
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed : null;
}

function sanitizeEventTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripUnsafeUnicode(raw);
  const codePoints = Array.from(cleaned);
  return codePoints.length > EVENT_TITLE_MAX ? codePoints.slice(0, EVENT_TITLE_MAX).join('') : cleaned;
}

function assertCaptureMeetingAccess(
  row: CaptureMeetingRow | undefined,
  actor: Extract<CommandContext['actor'], { type: 'user' }>,
  now: Date,
  forbiddenMessage: string,
): void {
  if (!row || isTextRetentionExpired(row.text_day, now)) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  // An extension token reaches only the meetings it created: any other is answered as one that does not exist.
  if (actor.extension) {
    const meetingTokenId = canonicalUuid(row.extension_token_id);
    const actorTokenId = canonicalUuid(actor.extension.tokenId);
    if (meetingTokenId === '' || meetingTokenId !== actorTokenId) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
  }
  if (canonicalUuid(row.recorder_user_id) !== canonicalUuid(actor.userId)) {
    throw new DomainError('FORBIDDEN', 403, forbiddenMessage);
  }
}

// Authorizes the recorder unlocked first (so non-readers, non-recorders, expired meetings, and wrong extension tokens
// never take advisory or row locks), then acquires lockMeetingMedia followed by FOR NO KEY UPDATE on the meeting row.
// This preserves the global meetings lock order (media advisory lock -> meeting row -> capture_session, matching
// meetings.bot.stop, meetings.media.record, and meetings.meeting.recording_stopped) so concurrent heartbeat/detach_event
// and recording_stopped calls cannot AB-BA deadlock, while re-verifying retention and ownership under the row lock.
async function lockCaptureMeeting(
  trx: CommandContext['trx'],
  orgId: string,
  meetingId: string,
  actor: Extract<CommandContext['actor'], { type: 'user' }>,
  now: Date,
  forbiddenMessage: string,
): Promise<void> {
  const precheck = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['recorder_user_id', 'extension_token_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  assertCaptureMeetingAccess(precheck, actor, now, forbiddenMessage);

  await lockMeetingMedia({ trx, orgId }, meetingId);

  const held = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['recorder_user_id', 'extension_token_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();

  if (!held) {
    // When meeting_update RLS returns 0 rows after waiting on lockMeetingMedia (for example a concurrent recorder
    // transfer or delete), re-read unlocked to distinguish a live non-recorder reader (403) from deletion/expiry (404).
    const readable = await trx
      .selectFrom('ludy_meetings.meeting')
      .select(['recorder_user_id', 'extension_token_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    assertCaptureMeetingAccess(readable, actor, now, forbiddenMessage);
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }

  assertCaptureMeetingAccess(held, actor, now, forbiddenMessage);
}

// The kind of client that is calling, from who is calling: an extension token carries client 'extension' or 'desktop', everything else is the app. A client never says it.
export function captureKindOf(ctx: CommandContext): CaptureKind {
  if (ctx.actor.type === 'user' && ctx.actor.extension) {
    return ctx.actor.extension.client === 'desktop' ? 'desktop' : 'extension';
  }
  return 'app';
}

// What identifies a call in this org: the hash of the org, the platform and the platform's meeting id. The org is part of it so one call in two orgs has two unrelated keys.
export function captureKeyOf(orgId: string, joinUrl: string): string | null {
  const call = captureCallOf(joinUrl);
  return call === null ? null : captureCallKey(orgId, call);
}

/**
 * Opens the capture of a meeting the caller has just made, or refuses with CAPTURE_ALREADY_RUNNING (409, details {kind, since} for an attendee only) when the call is already held; the command's transaction then rolls back,
 * the meeting row included. `start` is what the client said of the call; an extension token is a capture even when it said nothing.
 */
export async function openCapture(ctx: CommandContext, meetingId: string, start: CaptureStart | undefined, as?: CaptureKind): Promise<CaptureKind> {
  // `as` is the meeting bot's start (meetings.bot.start, #6080): the kind is then the bot's, never the caller's own, and nothing a client says can ask for it.
  const kind = as ?? captureKindOf(ctx);
  const now = clockNow(ctx);
  let joinUrl = start?.joinUrl ?? null;
  let agendaId: string | null = null;
  // The caller's own calendar event for this call, if they named one: the proof that they are an attendee (#4538).
  let eventKey: string | null = null;
  if (kind === 'desktop' && start?.agendaId !== undefined && ctx.actor.type === 'user') {
    // Ludy Desktop names an event only after the person confirmed it (ADR-0055 3.1 item 3, #5830): it must be one of the recorder's own that may be the call now. Anything else (another member's, gone, far,
    // already recorded, a whole-day block) is refused alike, so the answer tells nothing about events that are not theirs, and no meeting is left.
    // The same cap as the list the window was shown (meetings.capture.suggest): an event that was not offered is not accepted either.
    const near = await eventsNear(ctx, ctx.actor.userId, now, new Date(now.getTime() + CAPTURE_EVENT_AHEAD_MINUTES * 60_000), AGENDA_NEXT_MAX);
    const targetAgendaId = canonicalUuid(start.agendaId);
    const event = near.find((e) => canonicalUuid(e.id) === targetAgendaId);
    if (!event) throw new DomainError('CAPTURE_EVENT_NOT_NEAR', 422, 'This calendar event is not about to start');
    agendaId = event.id;
    eventKey = event.join_url === null ? null : captureKeyOf(ctx.orgId, event.join_url);
    if ((joinUrl === null || captureCallOf(joinUrl) === null) && event.join_url !== null) joinUrl = event.join_url;
  } else if (start?.agendaId !== undefined) {
    // The member's own event only (their row security shows no other, and a user caller's id is matched too); an id that is not theirs, or is gone, is left out rather than refused.
    const owner = ctx.actor.type === 'user' ? sql`AND user_id = ${ctx.actor.userId}::uuid` : sql``;
    const { rows } = await sql<{ id: string; join_url: string | null }>`
      SELECT id, join_url FROM ludy_meetings.calendar_agenda WHERE org_id = ${ctx.orgId}::uuid AND id = ${start.agendaId}::uuid ${owner}`.execute(ctx.trx);
    const event = rows[0];
    if (event) {
      agendaId = event.id;
      eventKey = event.join_url === null ? null : captureKeyOf(ctx.orgId, event.join_url);
      // The call's address is also read from the event when the client gave none, or one this cannot read.
      if ((joinUrl === null || captureCallOf(joinUrl) === null) && event.join_url !== null) joinUrl = event.join_url;
    }
  }
  const key = joinUrl === null ? null : captureKeyOf(ctx.orgId, joinUrl);
  const { rows: held } = await sql<{ kind: CaptureKind; since: Date | string }>`
    SELECT kind, since FROM ludy_meetings.capture_open(${meetingId}::uuid, ${kind}::text, ${agendaId}::uuid, ${key}::text)`.execute(ctx.trx);
  const holder = held[0];
  if (holder) {
    // Who holds the call, and since when, is told to an attendee only: a caller with their own calendar event for this very call (its address gives the same key, or the call is known by the event alone).
    // A member who merely knows the join address gets the same 409 without the details, so it cannot be used to learn that someone in the org is recording that call (#4538).
    // The recorder rule (capture_open, #5825, #5830, #5917) refuses a start of ANY kind while the same recorder has another live capture, and it answers first: when the recorder has one, it is the holder reported here, it is theirs to be told of,
    // and it is told as theirs (`own`: "you are already recording another meeting"), whatever the start named. Their own captures are what their own row security shows them.
    const ownLive =
      ctx.actor.type === 'user' &&
      (
        await sql<{ one: number }>`
          SELECT 1 AS one FROM ludy_meetings.capture_session
           WHERE org_id = ${ctx.orgId}::uuid AND recorder_user_id = ${ctx.actor.userId}::uuid AND meeting_id <> ${meetingId}::uuid
             AND ended_at IS NULL AND last_seen_at >= pg_catalog.now() - interval '90 seconds'
           LIMIT 1`.execute(ctx.trx)
      ).rows.length > 0;
    const attendee = ownLive || (agendaId !== null && (key === null || eventKey === key));
    const sinceDate = parseValidTimestamp(holder.since) ?? now;
    const details: CaptureRunning | undefined = attendee ? { kind: holder.kind, since: sinceDate.toISOString(), ...(ownLive ? { own: true as const } : {}) } : undefined;
    throw new DomainError('CAPTURE_ALREADY_RUNNING', 409, 'This meeting is already being recorded', details);
  }
  return kind;
}

/**
 * Ends the capture of a meeting, if it has one. Called where a meeting's recording ends: its media is recorded, or it is reported stopped. A capture already ended as lost is finished with the real reason, so
 * a late heartbeat cannot take the call back for a recording that is over. A no-op for a meeting with no capture, or one that already ended for a real reason.
 * Returns whether a live or lost capture was ended.
 */
export async function endCapture(ctx: CommandContext, meetingId: string, reason: CaptureEndedReason): Promise<boolean> {
  const now = clockNow(ctx);
  const result = await sql`
    UPDATE ludy_meetings.capture_session
       SET ended_at = COALESCE(ended_at, ${now}::timestamptz), ended_reason = ${reason}::text
     WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid AND (ended_at IS NULL OR ended_reason = 'lost')`.execute(ctx.trx);
  return Number(result.numAffectedRows ?? 0) > 0;
}

export const meetingCaptureHeartbeat = defineCommand({
  name: 'meetings.capture.heartbeat',
  input: zCaptureHeartbeat,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // The extension's meetings scope keeps alive, and ends, the capture of a meeting its own token created (ADR-0055 slice 1, #4123).
  extension: { scope: 'meetings' },
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<CaptureHeartbeatDone> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    const now = clockNow(ctx);
    await lockCaptureMeeting(ctx.trx, ctx.orgId, input.meetingId, ctx.actor, now, 'Only the meeting recorder may send its heartbeat');
    if (input.end === true) {
      const ended = await endCapture(ctx, input.meetingId, 'stopped');
      ctx.audit({ meetingId: input.meetingId, ended });
      return zCaptureHeartbeatDone.parse({ open: false });
    }
    const { rows } = await sql<{ open: boolean }>`SELECT ludy_meetings.capture_beat(${input.meetingId}::uuid) AS open`.execute(ctx.trx);
    const open = rows[0]?.open === true;
    ctx.audit({ meetingId: input.meetingId, open });
    return zCaptureHeartbeatDone.parse({ open });
  },
});

interface NearEvent {
  id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  join_url: string | null;
}

// The recorder's own events that overlap (from, to): from a connection that reads events now, not already linked to a meeting, and at most CAPTURE_EVENT_MAX_HOURS long (a whole-day block is nobody's call).
async function eventsNear(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string, from: Date, to: Date, limit: number): Promise<NearEvent[]> {
  const bounded = Number.isFinite(limit) ? Math.min(AGENDA_NEXT_MAX, Math.max(1, Math.trunc(limit))) : AGENDA_NEXT_MAX;
  const { rows } = await sql<{ id: string; title: unknown; starts_at: Date | string; ends_at: Date | string; join_url: string | null }>`
    SELECT a.id, a.title, a.starts_at, a.ends_at, a.join_url
    FROM ludy_meetings.calendar_agenda a
    JOIN ludy_kernel.calendar_connection c ON c.org_id = a.org_id AND c.id = a.connection_id
    WHERE a.org_id = ${ctx.orgId}::uuid AND a.user_id = ${userId}::uuid AND c.status = 'active' AND c.read_events
      AND a.all_day = false AND a.rsvp_status <> 'declined'
      AND a.meeting_id IS NULL AND a.ends_at > a.starts_at AND a.ends_at - a.starts_at <= ${`${CAPTURE_EVENT_MAX_HOURS} hours`}::interval
      AND a.starts_at < ${to}::timestamptz AND a.ends_at > ${from}::timestamptz
    ORDER BY a.starts_at, a.id LIMIT ${bounded}::integer`.execute(ctx.trx);
  // Skip corrupt rows whose timestamps are not real dates or do not span a positive interval rather than failing the whole list.
  const events: NearEvent[] = [];
  for (const row of rows) {
    const startsAt = parseValidTimestamp(row.starts_at);
    const endsAt = parseValidTimestamp(row.ends_at);
    if (startsAt === null || endsAt === null || endsAt.getTime() <= startsAt.getTime()) continue;
    events.push({
      id: row.id,
      title: sanitizeEventTitle(row.title),
      starts_at: startsAt,
      ends_at: endsAt,
      join_url: row.join_url,
    });
  }
  return events;
}

/** Extracts a lowercased, sanitized http(s) hostname (no embedded credentials, no trailing dots, DNS-bounded, max 100 chars), or null for any other URL. */
export function hostOf(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed === '' || /[\p{Cc}]/u.test(trimmed) || HAS_LONE_SURROGATE_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const normalized = stripUnsafeUnicode(parsed.hostname).toLowerCase().replace(/\.+$/, '');
  if (normalized === '' || normalized.length > HOST_MAX_LENGTH || /\s/u.test(normalized)) return null;
  const host = normalized.slice(0, 100).replace(/\.+$/, '');
  return host === '' ? null : host;
}

/**
 * What Ludy Desktop's start window offers (ADR-0055 section 3.1 item 3, #5830): the recorder's own events that may be the call now (running, or starting within 30 minutes; at most 5) with their ids, and the id of
 * the one the window may ASK about: the only one of them that starts within 15 minutes. Only a default for the screen: nothing is attached until the person confirms, and the server checks the id again when it comes
 * back with meetings.meeting.create. The title and times are the member's own calendar's, as in the agenda card, and the join address is told as its host only. A browser extension token does not reach it.
 */
export const meetingCaptureSuggest = defineQuery({
  name: 'meetings.capture.suggest',
  input: zCaptureSuggestInput,
  access: WRITERS,
  extension: { scope: 'agenda' },
  sensitive: true,
  handler: async (ctx: QueryContext): Promise<CaptureSuggest> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    if (ctx.actor.extension && ctx.actor.extension.client !== 'desktop') throw new DomainError('FORBIDDEN', 403, 'Only Ludy Desktop and the app can ask for this');
    const { rows: connected } = await sql<{ connected: boolean }>`
      SELECT EXISTS (SELECT 1 FROM ludy_kernel.calendar_connection c WHERE c.org_id = ${ctx.orgId}::uuid AND c.user_id = ${ctx.actor.userId}::uuid AND c.status = 'active' AND c.read_events) AS connected`.execute(ctx.trx);
    if (connected[0]?.connected !== true) return zCaptureSuggest.parse({ enabled: false, events: [], suggestedId: null });
    const now = clockNow(ctx);
    const events = await eventsNear(ctx, ctx.actor.userId, now, new Date(now.getTime() + CAPTURE_EVENT_AHEAD_MINUTES * 60_000), AGENDA_NEXT_MAX);
    const suggestCutoff = now.getTime() + CAPTURE_SUGGEST_MINUTES * 60_000;
    const soon = events.filter((e) => e.starts_at.getTime() < suggestCutoff);
    return zCaptureSuggest.parse({
      enabled: true,
      events: events.map((e) => ({
        id: e.id,
        title: e.title,
        startsAt: e.starts_at.toISOString(),
        endsAt: e.ends_at.toISOString(),
        joinHost: hostOf(e.join_url),
      })),
      suggestedId: soon.length === 1 && soon[0] ? soon[0].id : null,
    });
  },
});

/**
 * "Không phải cuộc họp này" (#5830): the recorder takes the event and the address off the open capture of a meeting their own desktop token created, so the call is unknown again and another member's capture of
 * the event is no longer refused because of it. The capture keeps recording and is still the recorder's one live capture (capture_open's recorder rule). The database function does the write.
 */
export const meetingCaptureDetachEvent = defineCommand({
  name: 'meetings.capture.detach_event',
  input: zCaptureDetachEvent,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  extension: { scope: 'meetings' },
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<CaptureDetached> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    // Only Ludy Desktop and the app take an event off (as meetings.capture.suggest): a browser extension token never attached one.
    if (ctx.actor.extension && ctx.actor.extension.client !== 'desktop') {
      throw new DomainError('FORBIDDEN', 403, 'Only Ludy Desktop and the app can do this');
    }
    const now = clockNow(ctx);
    await lockCaptureMeeting(ctx.trx, ctx.orgId, input.meetingId, ctx.actor, now, 'Only the meeting recorder may do this');
    const { rows } = await sql<{ done: boolean }>`SELECT ludy_meetings.capture_detach(${input.meetingId}::uuid) AS done`.execute(ctx.trx);
    const detached = rows[0]?.done === true;
    ctx.audit({ meetingId: input.meetingId, detached });
    return zCaptureDetached.parse({ meetingId: input.meetingId, detached });
  },
});

export const captureQueries = [meetingCaptureSuggest];

export const captureCommands = [meetingCaptureHeartbeat, meetingCaptureDetachEvent];
