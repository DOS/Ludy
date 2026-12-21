// SPDX-License-Identifier: AGPL-3.0-only
// "Kiểm tra trước khi chia sẻ ra ngoài" (#9049, ADR-0049): before the recorder turns on the read-only minutes link or sends the follow-up mail, the recorder's own Vy points at the lines of the PUBLISHED minutes an
// outsider should probably not read. Only the recorder; the model writes no text (numbers and fixed categories), and Ludy sends and stores nothing.
//   meetings.share_check.status   the recorder of a meeting with published minutes: whether there is anything to check, how many lines Vy would read, how many the contact rule keeps out, and whether the caller's
//                                 own Vy may be asked, and why not. Any other reader gets `not_recorder`; the button is not shown without AI, so there is no code-built check.
//   meetings.share_check.facts    internal query returning the numbered published lines (summary sentences, decisions, action item titles): never a transcript line, a draft, a note or the meeting title.
//   meetings.share_check.start    R1 command that starts the recorder's own Vy run under meetings.share_check after the recorder, published, AI-off, permission and budget gates.
// The read runs as the caller (row security): a meeting the caller cannot read, or whose text date has passed, is a 404 as for the minutes page. A line that holds a phone number, an address or a link, and an
// action item flagged contact_in_title, is never given to the model; it is counted, so the recorder is told to read those lines.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  SHARE_CHECK_LINES_MAX,
  SHARE_CHECK_SKIPPED_MAX,
  shareCheckBoundDecisions,
  shareCheckFlat,
  shareCheckLines,
  zMeetingRef,
  zShareCheckFacts,
  zShareCheckStarted,
  zShareCheckStatus,
  type ShareCheckFacts,
  type ShareCheckStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';

const SHARE_CHECK_FEATURE = 'meetings.share_check';

export { SHARE_CHECK_DECISIONS_LIMIT } from '@ludy/kernel-contract';

/** Maximum published action_item rows fetched per share-check read (lines cap + skipped cap + 1 truncation sentinel). */
export const SHARE_CHECK_ACTION_ITEMS_LIMIT = SHARE_CHECK_LINES_MAX + SHARE_CHECK_SKIPPED_MAX + 1;

export interface ShareCheckActionItemRow {
  title: string;
  flagged: boolean;
}

export interface ShareCheckMeeting {
  id: string;
  recorder_user_id: string;
  language: 'vi' | 'en';
}

type Published = { kind: 'not_published' } | ({ kind: 'ok'; language: 'vi' | 'en' } & Pick<ShareCheckFacts, 'lines' | 'skipped' | 'more'>);

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check the minutes before sharing them');

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: { now?: Date }): Date {
  return 'now' in ctx && ctx.now instanceof Date ? ctx.now : new Date();
}

/** Maps a non-null `vyReason(ctx)` refusal to the share-check DomainError code and HTTP status (fail closed). */
export function assertShareCheckVyAllowed(reason: Awaited<ReturnType<typeof vyReason>>): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('SHARE_CHECK_OFF', 422, 'Vy checking the minutes before sharing is turned off for this workspace');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  throw new DomainError('SHARE_CHECK_OFF', 422, 'Vy checking the minutes before sharing is turned off for this workspace');
}

/**
 * Pure aggregation over published summary, decisions (bounded by `shareCheckBoundDecisions`), and bounded action-item rows.
 * Counts only non-blank flagged titles via `shareCheckFlat` so control/zero-width/bidi-only titles do not
 * falsely inflate `skipped`, saturates `skipped` at `SHARE_CHECK_SKIPPED_MAX`, and propagates `more: true`
 * whenever either `shareCheckLines` truncates lines or the action-item query hits `SHARE_CHECK_ACTION_ITEMS_LIMIT`.
 */
export function buildShareCheckPayload(
  summary: string,
  decisions: readonly string[],
  rows: readonly ShareCheckActionItemRow[],
): Pick<ShareCheckFacts, 'lines' | 'skipped' | 'more'> {
  const truncated = rows.length >= SHARE_CHECK_ACTION_ITEMS_LIMIT;
  // The decisions are cut the same way before the guard reads them (#11293): below the bound they are given as they are; from the bound on, the ones past it are not shown (the first two are read by the guard as neighbours of
  // the last one shown, so a number or an address broken over the cut is found), the ones that are not blank are counted in `skipped`, and `more` is true.
  const bounded = shareCheckBoundDecisions(decisions);
  // An item flagged contact_in_title is counted and kept out, whatever the rule of today says of its title.
  let flagged = 0;
  const items: string[] = [];
  for (const row of rows) {
    if (row.flagged) {
      if (shareCheckFlat(row.title) !== '') flagged += 1;
    } else {
      items.push(row.title);
    }
  }
  const built = shareCheckLines({ summary, decisions: bounded.given, beyond: bounded.beyond, cut: bounded.cut, items });
  return {
    lines: built.lines,
    skipped: Math.min(built.skipped + flagged + bounded.heldBack, SHARE_CHECK_SKIPPED_MAX),
    more: built.more || truncated || bounded.cut,
  };
}

// Loads the meeting metadata needed by share-check in one query (id, recorder_user_id, language, text_retention_date),
// failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date relative to ctx.now.
export async function readShareCheckMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
): Promise<ShareCheckMeeting> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(clockNow(ctx)))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    language: meeting.language === 'en' ? 'en' : 'vi',
  };
}

// The published minutes of one meeting as the numbered lines Vy would read, read as the caller. The recorder gate is the caller's: this only reads.
async function readPublished(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  meeting: Pick<ShareCheckMeeting, 'id' | 'language'>,
): Promise<Published> {
  const result = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['summary', 'decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meeting.id)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  if (!result) return { kind: 'not_published' };
  const decisions = Array.isArray(result.decisions) ? (result.decisions as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', sql<boolean>`pg_catalog.jsonb_exists(flags, 'contact_in_title')`.as('flagged')])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meeting.id)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(SHARE_CHECK_ACTION_ITEMS_LIMIT)
    .execute();
  const payload = buildShareCheckPayload(result.summary, decisions, rows);
  return { kind: 'ok', language: meeting.language, ...payload };
}

const notReady = (meetingId: string, reason: 'not_published' | 'empty' | 'not_recorder'): ShareCheckStatus =>
  zShareCheckStatus.parse({ meetingId, ready: false, notReadyReason: reason, lines: 0, skipped: 0, more: false, available: false, reason: null, estimate: null });

/** The button: only the recorder gets a ready answer. The expected cost is added by the API route, which knows the price. */
export const shareCheckStatus = defineQuery({
  name: 'meetings.share_check.status',
  input: zMeetingRef,
  access: ROLES,
  // It reads the published minutes to count their lines, so a read leaves the same before_read audit row as the other readers of a meeting's content (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ShareCheckStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await readShareCheckMeeting(ctx, input.meetingId);
    if (meeting.recorder_user_id !== userId) return notReady(input.meetingId, 'not_recorder');
    const data = await readPublished(ctx, meeting);
    if (data.kind !== 'ok') return notReady(input.meetingId, data.kind);
    if (data.lines.length === 0) return notReady(input.meetingId, 'empty');
    const vy = await vyReason(ctx);
    const blocked = vy === 'forbidden' || vy === 'budget' || vy === 'off' || vy === 'paused';
    return zShareCheckStatus.parse({
      meetingId: input.meetingId,
      ready: true,
      notReadyReason: null,
      lines: data.lines.length,
      skipped: data.skipped,
      more: data.more,
      available: !blocked,
      reason: blocked ? vy : null,
      estimate: null,
    });
  },
});

/** Route-only query returning the numbered published lines for the check prompt (never a transcript line, a draft, a note or the meeting title). Recorder only. */
export const shareCheckFacts = defineQuery({
  name: 'meetings.share_check.facts',
  input: zMeetingRef,
  access: ROLES,
  // The published minutes' lines: an audited read like meetings.result.get and meetings.chat_recap.facts (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ShareCheckFacts> => {
    const userId = userOf(ctx.actor);
    const meeting = await readShareCheckMeeting(ctx, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw recorderOnly();
    assertShareCheckVyAllowed(await vyReason(ctx));
    const data = await readPublished(ctx, meeting);
    if (data.kind === 'not_published') throw new DomainError('SHARE_CHECK_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    return zShareCheckFacts.parse({ meetingId: input.meetingId, language: data.language, lines: data.lines, skipped: data.skipped, more: data.more });
  },
});

/** Starts the recorder's own ephemeral Vy run under meetings.share_check after enforcing every gate. The audit row holds ids only. */
export const shareCheckStart = defineCommand({
  name: 'meetings.share_check.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const preMeeting = await readShareCheckMeeting(ctx, input.meetingId);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly();
    try {
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
        // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
        // Distinguish a concurrent recorder transfer on a still-readable, unexpired meeting (403)
        // from concurrent deletion or retention expiry (404).
        const readable = await readShareCheckMeeting(ctx, input.meetingId);
        if (readable.recorder_user_id !== userId) throw recorderOnly();
      }
      throw error;
    }
    const meeting = await readShareCheckMeeting(ctx, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw recorderOnly();
    const data = await readPublished(ctx, meeting);
    if (data.kind === 'not_published') throw new DomainError('SHARE_CHECK_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    // Nothing left to read after the contact rule: no run is opened (the status says so too).
    if (data.lines.length === 0) throw new DomainError('SHARE_CHECK_EMPTY', 422, 'There is nothing to check in these minutes');
    assertShareCheckVyAllowed(await vyReason(ctx));
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: SHARE_CHECK_FEATURE,
      subjectType: SHARE_CHECK_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zShareCheckStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const shareCheckCommands = [shareCheckStart];
export const shareCheckQueries = [shareCheckStatus, shareCheckFacts];
