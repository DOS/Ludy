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
  SHARE_CHECK_SKIPPED_MAX,
  SHARE_CHECK_SOURCE_MAX,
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
import { ROLES, openMeeting, userOf } from './transcript.ts';

const SHARE_CHECK_FEATURE = 'meetings.share_check';

type Published = { kind: 'not_published' } | ({ kind: 'ok'; language: 'vi' | 'en' } & Pick<ShareCheckFacts, 'lines' | 'skipped' | 'more'>);

// The published minutes of one meeting as the numbered lines Vy would read, read as the caller. The recorder gate is the caller's: this only reads.
async function readPublished(ctx: CommandContext | QueryContext, meetingId: string): Promise<Published> {
  const result = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['summary', 'decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  if (!result) return { kind: 'not_published' };
  const decisions = Array.isArray(result.decisions) ? (result.decisions as unknown[]).filter((d): d is string => typeof d === 'string').slice(0, SHARE_CHECK_SOURCE_MAX + 2) : [];
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['title', sql<boolean>`pg_catalog.jsonb_exists(flags, 'contact_in_title')`.as('flagged')])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    // Two rows more than the check gives to the model: the guard reads them (a number or an address cut over three facts), and the card can say the minutes were longer (#9138).
    .limit(SHARE_CHECK_SOURCE_MAX + 2)
    .execute();
  // An item flagged contact_in_title is counted and kept out, whatever the rule of today says of its title.
  const flagged = rows.filter((row) => row.flagged && row.title.trim() !== '').length;
  // The decisions were cut at SHARE_CHECK_SOURCE_MAX + 2 above, and the rows by the row limit: `cap` says so, and the guard reads two facts past the cut and holds the facts at the cut.
  const built = shareCheckLines(
    { summary: result.summary, decisions, items: rows.filter((row) => !row.flagged).map((row) => row.title) },
    { sourceMax: SHARE_CHECK_SOURCE_MAX, decisionsCut: decisions.length > SHARE_CHECK_SOURCE_MAX, itemsCut: rows.length > SHARE_CHECK_SOURCE_MAX },
  );
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select('language')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirstOrThrow();
  return { kind: 'ok', language: meeting.language === 'en' ? 'en' : 'vi', lines: built.lines, skipped: Math.min(built.skipped + flagged, SHARE_CHECK_SKIPPED_MAX), more: built.more };
}

const notReady = (meetingId: string, reason: 'not_published' | 'empty' | 'not_recorder'): ShareCheckStatus =>
  zShareCheckStatus.parse({ meetingId, ready: false, notReadyReason: reason, lines: 0, skipped: 0, more: false, available: false, reason: null, estimate: null });

// Whether the caller is the recorder of a meeting they can read (404 when they cannot read it at all).
async function isRecorder(ctx: CommandContext | QueryContext, meetingId: string): Promise<boolean> {
  const userId = userOf(ctx.actor);
  const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId);
  return meeting.recorder_user_id === userId;
}

const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check the minutes before sharing them');

/** The button: only the recorder gets a ready answer. The expected cost is added by the API route, which knows the price. */
const shareCheckStatus = defineQuery({
  name: 'meetings.share_check.status',
  input: zMeetingRef,
  access: ROLES,
  // It reads the published minutes to count their lines, so a read leaves the same before_read audit row as the other readers of a meeting's content (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ShareCheckStatus> => {
    if (!(await isRecorder(ctx, input.meetingId))) return notReady(input.meetingId, 'not_recorder');
    const data = await readPublished(ctx, input.meetingId);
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
const shareCheckFacts = defineQuery({
  name: 'meetings.share_check.facts',
  input: zMeetingRef,
  access: ROLES,
  // The published minutes' lines: an audited read like meetings.result.get and meetings.chat_recap.facts (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ShareCheckFacts> => {
    if (!(await isRecorder(ctx, input.meetingId))) throw recorderOnly();
    const data = await readPublished(ctx, input.meetingId);
    if (data.kind === 'not_published') throw new DomainError('SHARE_CHECK_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    return zShareCheckFacts.parse({ meetingId: input.meetingId, language: data.language, lines: data.lines, skipped: data.skipped, more: data.more });
  },
});

/** Starts the recorder's own ephemeral Vy run under meetings.share_check after enforcing every gate. The audit row holds ids only. */
const shareCheckStart = defineCommand({
  name: 'meetings.share_check.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    if (!(await isRecorder(ctx, input.meetingId))) throw recorderOnly();
    const data = await readPublished(ctx, input.meetingId);
    if (data.kind === 'not_published') throw new DomainError('SHARE_CHECK_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    // Nothing left to read after the contact rule: no run is opened (the status says so too).
    if (data.lines.length === 0) throw new DomainError('SHARE_CHECK_EMPTY', 422, 'There is nothing to check in these minutes');
    const vy = await vyReason(ctx);
    if (vy === 'off') throw new DomainError('SHARE_CHECK_OFF', 422, 'Vy checking the minutes before sharing is turned off for this workspace');
    if (vy === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    if (vy === 'paused' || vy === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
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
