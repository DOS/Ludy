// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt cho nhóm chat" (#8896, ADR-0049): a short recap of the PUBLISHED decisions and action items of a meeting, to copy into a Zalo or Messenger group. Ludy sends nothing.
//   meetings.chat_recap.status   readers (owner, admin, member; the recorder too) of a published, unredacted meeting: the code-built recap (works with AI off), whether the caller's own Vy may be asked, and why not.
//   meetings.chat_recap.facts    internal query returning only the published decisions and published action items (never the summary, a transcript line, a draft, a note or the meeting title).
//   meetings.chat_recap.start    R1 command that starts the caller's own Vy run under meetings.chat_recap after the reader, published, redaction, AI-off, permission and budget gates.
// The read runs as the caller (row security): a meeting the caller cannot read, or whose text date has passed, is a 404 as for the minutes page, and an item flagged contact_in_title is left out as in the
// org-wide minutes read. A decision, an owner or a date that carries a phone number, an address or a link stays out too, whatever flag it has.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  CHAT_RECAP_DECISIONS_MAX,
  CHAT_RECAP_ITEMS_MAX,
  REDACTION_MARK_BY_KIND,
  chatRecapLines,
  zChatRecapFacts,
  zChatRecapStarted,
  zChatRecapStatus,
  zMeetingRef,
  type ChatRecapFacts,
  type ChatRecapStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { itemFlags } from './results.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

const CHAT_RECAP_FEATURE = 'meetings.chat_recap';
const REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND);

// A grouped amount written with its currency ("15.000.000 đ") is a figure, not a phone number, and a decision about a budget must not be left out of the recap for its ten characters. The same rule as hasShownContact
// of the member-Vy checks (packages/agent, which a module may not import): an amount is set aside unless a phone prefix stands right before it ("+84 901.234.567 đ").
const CURRENCY_GROUPED_AMOUNT_RE = /(?:^|(?<=[\s(]))(?!84\.)[1-9]\d{0,2}(?:\.\d{3}){2,}(?=[ \t]{0,4}(?:đồng|vnđ|vnd|usd|eur|đ|₫)(?![\p{L}\p{N}]))/giu;
const PHONE_PREFIX_RE = /(?:^|[^\p{L}\p{N}])(?:\+?84|\(\+?84\)|0\d{0,3}|\(0\d{0,3}\))[ \t.-]{1,6}$/u;

/** Whether a text carries a phone number, an email address or a link (the rule that flags an action item `contact_in_title`, without reading a grouped amount in money as a phone number). */
const carriesContact = (text: string): boolean => {
  const masked = text.replace(CURRENCY_GROUPED_AMOUNT_RE, (match, offset: number, full: string) => (PHONE_PREFIX_RE.test(full.slice(Math.max(0, offset - 12), offset)) ? match : ' '));
  return itemFlags(masked).includes('contact_in_title');
};

/** Whether any published text holds a redaction mark (the minutes are then not recapped). */
export function recapRedacted(texts: readonly string[]): boolean {
  return texts.some((text) => REDACTION_MARKS.some((mark) => text.includes(mark)));
}

/** The decisions and items the recap draws from: at most the cap of each, and none that carries a contact detail in any of its texts. */
export function recapSource(
  decisions: readonly string[],
  items: ReadonlyArray<{ id: string; title: string; who: string; when: string }>,
): Pick<ChatRecapFacts, 'decisions' | 'items'> {
  return {
    decisions: decisions.filter((text) => text.trim() !== '' && !carriesContact(text)).slice(0, CHAT_RECAP_DECISIONS_MAX),
    items: items
      .filter((item) => item.title.trim() !== '' && ![item.title, item.who, item.when].some(carriesContact))
      .slice(0, CHAT_RECAP_ITEMS_MAX),
  };
}

type Published =
  | { kind: 'not_published' }
  | { kind: 'redacted' }
  | { kind: 'ok'; language: 'vi' | 'en'; decisions: string[]; items: ChatRecapFacts['items'] };

async function readPublished(ctx: CommandContext | QueryContext, meetingId: string): Promise<Published> {
  const result = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  if (!result) return { kind: 'not_published' };
  const decisions = Array.isArray(result.decisions) ? (result.decisions as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'title', 'who_drafted', 'when_drafted'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    // An item whose title carries a phone number, an email or a link (flag contact_in_title) is left out, as in the org-wide minutes read. Not `flags = '[]'`: that would also drop asked_aloud,
    // which says only that the item was said in the meeting.
    .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const items = rows.map((row) => ({ id: row.id, title: row.title, who: row.who_drafted, when: row.when_drafted }));
  if (recapRedacted([...decisions, ...items.flatMap((i) => [i.title, i.who, i.when])])) return { kind: 'redacted' };
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select('language')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirstOrThrow();
  return { kind: 'ok', language: meeting.language === 'en' ? 'en' : 'vi', decisions, items };
}

const notReady = (meetingId: string, reason: 'not_published' | 'redacted' | 'empty'): ChatRecapStatus =>
  zChatRecapStatus.parse({ meetingId, ready: false, notReadyReason: reason, lines: [], shortLines: [], total: 0, available: false, reason: null, estimate: null });

/** Readers' recap button: the code-built recap (works with AI off) and whether the caller's own Vy may be asked. The estimate is added by the API route, which knows the price. */
const chatRecapStatus = defineQuery({
  name: 'meetings.chat_recap.status',
  input: zMeetingRef,
  access: ROLES,
  // It returns published decisions and item titles, so a read leaves the same before_read audit row as the other readers of a meeting's content (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ChatRecapStatus> => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const data = await readPublished(ctx, input.meetingId);
    if (data.kind !== 'ok') return notReady(input.meetingId, data.kind);
    const source = recapSource(data.decisions, data.items);
    const full = chatRecapLines(source, false);
    if (full.lines.length === 0) return notReady(input.meetingId, 'empty');
    const short = chatRecapLines(source, true);
    const vy = await vyReason(ctx);
    const blocked = vy === 'forbidden' || vy === 'budget' || vy === 'off' || vy === 'paused';
    return zChatRecapStatus.parse({
      meetingId: input.meetingId,
      ready: true,
      notReadyReason: null,
      lines: full.lines,
      shortLines: short.lines,
      total: full.total,
      available: !blocked,
      reason: blocked ? vy : null,
      estimate: null,
    });
  },
});

/** Route-only query returning the published decisions and items for the recap prompt (never the summary, a transcript, a draft, a note or the meeting title). */
const chatRecapFacts = defineQuery({
  name: 'meetings.chat_recap.facts',
  input: zMeetingRef,
  access: ROLES,
  // The published decisions and items: an audited read like meetings.result.get and meetings.catch_up.facts (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ChatRecapFacts> => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const data = await readPublished(ctx, input.meetingId);
    if (data.kind === 'not_published') throw new DomainError('CHAT_RECAP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.kind === 'redacted') throw new DomainError('CHAT_RECAP_REDACTED', 422, 'Meeting minutes contain redacted content');
    return zChatRecapFacts.parse({ meetingId: input.meetingId, language: data.language, ...recapSource(data.decisions, data.items) });
  },
});

/** Starts the caller's own ephemeral Vy run under meetings.chat_recap after enforcing every gate. */
const chatRecapStart = defineCommand({
  name: 'meetings.chat_recap.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const data = await readPublished(ctx, input.meetingId);
    if (data.kind === 'not_published') throw new DomainError('CHAT_RECAP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.kind === 'redacted') throw new DomainError('CHAT_RECAP_REDACTED', 422, 'Meeting minutes contain redacted content');
    // Nothing left to recap after the contact rule: no run is opened (the status says so too).
    if (chatRecapLines(recapSource(data.decisions, data.items), false).lines.length === 0) throw new DomainError('CHAT_RECAP_EMPTY', 422, 'There is nothing to recap in these minutes');
    const vy = await vyReason(ctx);
    if (vy === 'off') throw new DomainError('CHAT_RECAP_OFF', 422, 'Vy writing the chat recap is turned off for this workspace');
    if (vy === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    if (vy === 'paused' || vy === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: CHAT_RECAP_FEATURE,
      subjectType: CHAT_RECAP_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zChatRecapStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const chatRecapCommands = [chatRecapStart];
export const chatRecapQueries = [chatRecapStatus, chatRecapFacts];
