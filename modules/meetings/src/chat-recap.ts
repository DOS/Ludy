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
  factFlat,
  factsHeldBack,
  zChatRecapFacts,
  zChatRecapStarted,
  zChatRecapStatus,
  zMeetingRef,
  type ChatRecapFacts,
  type ChatRecapStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { heldInSentSequence } from './minute-facts.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

const CHAT_RECAP_FEATURE = 'meetings.chat_recap';
const REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND);

/** Whether any published text holds a redaction mark (the minutes are then not recapped). */
export function recapRedacted(texts: readonly string[]): boolean {
  return texts.some((text) => REDACTION_MARKS.some((mark) => text.includes(mark)));
}

// Blank for the recap: nothing but whitespace or invisible characters.
const blank = (text: string): boolean => factFlat(text) === '';

/**
 * The decisions and items the recap draws from: at most the cap of each, and none that carries a contact detail in any of its texts, alone or with its neighbours (the shared guard `factsHeldBack`: a number or an
 * address broken over two or three decisions, or over two or three item titles, reads whole once the model puts them together, so the pieces stay out). An item is also read as its own title, owner and date together.
 * The held-set is computed over everything read, before the cap, so a cap never cuts a number in the middle.
 */
export function recapSource(
  decisions: readonly string[],
  items: ReadonlyArray<{ id: string; title: string; who: string; when: string }>,
): Pick<ChatRecapFacts, 'decisions' | 'items'> {
  const decisionHeld = factsHeldBack(decisions);
  // Each item is also read as its own title, owner and date together; an item kept out for that counts as held back in the titles, so the two sides of it are neighbours.
  const ownHeld = items.map((item) => {
    const parts = [item.title, item.who, item.when];
    const own = factsHeldBack(parts);
    return parts.some((part, at) => !blank(part) && own[at] === true);
  });
  const titleHeld = factsHeldBack(items.map((item) => item.title), {}, { alsoHeld: ownHeld });
  const kept = {
    decisions: decisions.filter((text, index) => !blank(text) && decisionHeld[index] !== true).slice(0, CHAT_RECAP_DECISIONS_MAX),
    items: items.filter((item, index) => !blank(item.title) && titleHeld[index] !== true).slice(0, CHAT_RECAP_ITEMS_MAX),
  };
  // The caps leave the last decision next to the first item, and the model reads an item's title, owner and date one after the other and then the next item: the SENT sequence (decisions, then each item's title,
  // owner, date) is judged as one (#9110). An item with any of its three texts held is left out, as it was when an owner or a date held a contact detail alone.
  const sent = [...kept.decisions, ...kept.items.flatMap((item) => [item.title, item.who, item.when])];
  const heldSent = heldInSentSequence(sent);
  let at = 0;
  const decisionsSent = kept.decisions.filter(() => heldSent[at++] !== true);
  const itemsSent = kept.items.filter(() => {
    const own = [heldSent[at], heldSent[at + 1], heldSent[at + 2]];
    at += 3;
    return !own.some((value) => value === true);
  });
  return { decisions: decisionsSent, items: itemsSent };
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
