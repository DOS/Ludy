// SPDX-License-Identifier: AGPL-3.0-only
// Catch-up summary for a member who missed a meeting (L33, #5130, ADR-0049):
//   meetings.catch_up.status   readers only (non-readers get 404; recorder gets reason: 'is_recorder'); checks published minutes and redaction,
//                              builds `yourItems` deterministically in code (`who_parsed === userId` or folded display-name match), and adds Vy readiness.
//   meetings.catch_up.facts    internal query returning only published summary, published decisions, published action items, language and askerName (no transcript/draft/notes).
//   meetings.catch_up.start    R1 command that starts the member's own Vy run under meetings.catch_up after enforcing reader, published, redaction, AI-off, permission, and budget gates.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  CATCH_UP_YOUR_ITEMS_MAX,
  REDACTION_MARK_BY_KIND,
  zCatchUpFacts,
  zCatchUpStarted,
  zCatchUpStatus,
  zMeetingRef,
  type CatchUpFacts,
  type CatchUpStatus,
  type CatchUpYourItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { ASSIGNEE_HONORIFICS } from './assignee-match.ts';
import { vyReason } from './ask.ts';
import { plainName } from './plain-name.ts';
import { cleanName } from './speaker.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

const CATCH_UP_FEATURE = 'meetings.catch_up';
// The marks in NFC, the form texts are compared in: a text typed or pasted in NFD (decomposed accents, as macOS and iOS input methods can send) still matches (#10350).
const REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND).map((mark) => mark.normalize('NFC'));
// The most active published action items one catch-up reads (#10350): a bounded read. The redaction check still covers every published item, dismissed ones and any past this cap included.
const CATCH_UP_ITEMS_READ_MAX = 200;
const FOLDED_HONORIFICS = new Set(ASSIGNEE_HONORIFICS.map((word) => plainName(word)));

export interface CatchUpActionRow {
  id: string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  when_parsed: string | null;
  status: 'suggested' | 'accepted' | 'dismissed';
  task_id: string | null;
}

function nameWords(raw: string, stripHonorifics: boolean): string[] {
  const withoutParens = raw.replace(/\([^)]*\)/g, ' ');
  const folded = plainName(withoutParens);
  if (folded === '') return [];
  const words = folded.split(/\s+/).filter((w) => w !== '');
  while (stripHonorifics && words[0] !== undefined && FOLDED_HONORIFICS.has(words[0])) {
    words.shift();
  }
  return words;
}

// The whole name, word for word (case, accents and an honorific aside): "chị Nguyễn Thị An" is the reader "Nguyễn Thị An". A given name alone ("An", "chị An") is not the reader: another member
// can share it, and a colleague's item must not be told to the reader as theirs (#5796). A drafted name that names an attendee is parsed to that person (who_parsed) when the recorder
// saves it, and that is the way to an item of one's own.
function matchesReaderName(whoDrafted: string, askerName: string): boolean {
  const askerWords = nameWords(askerName, false);
  if (askerWords.length === 0) return false;
  const same = (words: readonly string[]) => words.length === askerWords.length && words.every((word, idx) => askerWords[idx] === word);
  // As written first (a reader whose own name starts with an honorific word, "Anh Thư"), then with the leading honorifics aside ("chị Nguyễn Thị An"); the name is folded once.
  const whoWords = nameWords(whoDrafted, false);
  if (same(whoWords)) return true;
  let start = 0;
  while (start < whoWords.length && FOLDED_HONORIFICS.has(whoWords[start] as string)) start += 1;
  return start > 0 && same(whoWords.slice(start));
}

function matchCatchUpItem(row: CatchUpActionRow, userId: string, askerName: string): 'user_id' | 'name' | null {
  if (row.who_parsed === userId) return 'user_id';
  if (row.who_parsed !== null) return null;
  return matchesReaderName(row.who_drafted, askerName) ? 'name' : null;
}

/** Returns true if any text in the published minutes contains a redaction mark. */
export function hasRedactedMinutes(texts: readonly string[]): boolean {
  return texts.some((text) => {
    const nfc = text.normalize('NFC');
    return REDACTION_MARKS.some((mark) => nfc.includes(mark));
  });
}

/** Builds a reader's deterministic "Việc của bạn" list from published action items (capped at 25). */
export function yourCatchUpItems(items: readonly CatchUpActionRow[], userId: string, askerName: string): CatchUpYourItem[] {
  const out: CatchUpYourItem[] = [];
  for (const row of items) {
    if (row.status === 'dismissed') continue;
    const matchedBy = matchCatchUpItem(row, userId, askerName);
    if (matchedBy === null) continue;
    out.push({
      itemId: row.id,
      title: row.title,
      who: row.who_drafted,
      when: row.when_drafted,
      whenDate: row.when_parsed,
      status: row.status,
      taskId: row.task_id,
      matchedBy,
    });
    if (out.length >= CATCH_UP_YOUR_ITEMS_MAX) break;
  }
  return out;
}

async function askerDisplayName(ctx: CommandContext | QueryContext, userId: string): Promise<string> {
  const { rows } = await sql<{ display_name: string | null }>`SELECT display_name FROM ludy_kernel.member_profiles(ARRAY[${userId}]::uuid[])`.execute(ctx.trx);
  return cleanName(rows[0]?.display_name);
}

function parseDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

// Fails closed over every published action item of the meeting (#10350): a dismissed one and any past the read cap are not read into the catch-up, but a mark in any of them still refuses it.
// Compared in NFC on both sides, as hasRedactedMinutes does.
async function anyPublishedItemRedacted(ctx: CommandContext | QueryContext, meetingId: string): Promise<boolean> {
  const { rows } = await sql<{ redacted: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_meetings.action_item a, pg_catalog.unnest(${sql.val(REDACTION_MARKS)}::text[]) AS m(mark)
      WHERE a.org_id = ${ctx.orgId}::uuid AND a.meeting_id = ${meetingId}::uuid AND a.stage = 'published'
        AND (pg_catalog.strpos(pg_catalog.normalize(a.title, 'NFC'), m.mark) > 0
          OR pg_catalog.strpos(pg_catalog.normalize(a.who_drafted, 'NFC'), m.mark) > 0
          OR pg_catalog.strpos(pg_catalog.normalize(a.when_drafted, 'NFC'), m.mark) > 0)
    ) AS redacted`.execute(ctx.trx);
  return rows[0]?.redacted !== false;
}

/** The Vy gate of a catch-up run, the same codes for meetings.catch_up.start and meetings.catch_up.facts (#10350). */
async function assertVyForCatchUp(ctx: CommandContext | QueryContext): Promise<void> {
  const vy = await vyReason(ctx);
  if (vy === 'off') throw new DomainError('CATCH_UP_OFF', 422, 'Vy catch-up is turned off for this workspace');
  if (vy === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (vy === 'paused' || vy === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
}

async function readPublishedForCatchUp(ctx: CommandContext | QueryContext, meetingId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['id', 'summary', 'decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  if (!row) return null;
  const decisions = parseDecisions(row.decisions);
  const published = { id: row.id, summary: row.summary, decisions };
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'status', 'title', 'who_drafted', 'who_parsed', 'when_drafted', sql<string | null>`when_parsed::text`.as('when_parsed'), 'task_id'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    // Dismissed items are not part of a catch-up (#10350); leaving them out here also keeps them from taking the bounded read's slots.
    .where('status', '<>', 'dismissed')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(CATCH_UP_ITEMS_READ_MAX)
    .execute();
  const items: CatchUpActionRow[] = rows.map((item) => ({
    id: item.id,
    title: item.title,
    who_drafted: item.who_drafted,
    who_parsed: item.who_parsed,
    when_drafted: item.when_drafted,
    when_parsed: item.when_parsed,
    status: item.status,
    task_id: item.task_id,
  }));
  const texts = [published.summary, ...published.decisions, ...items.flatMap((i) => [i.title, i.who_drafted, i.when_drafted])];
  return { published, items, redacted: hasRedactedMinutes(texts) || (await anyPublishedItemRedacted(ctx, meetingId)) };
}

/** Reader-only catch-up readiness and deterministic "Việc của bạn" list (works with AI off). */
const catchUpStatus = defineQuery({
  name: 'meetings.catch_up.status',
  input: zMeetingRef,
  access: ROLES,
  // It returns the reader's own item titles from published minutes, so a read leaves the same before_read audit row as the other readers of a meeting's content (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<CatchUpStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id === userId) {
      return zCatchUpStatus.parse({ meetingId: input.meetingId, available: false, reason: 'is_recorder', yourItems: [], estimate: null });
    }
    const data = await readPublishedForCatchUp(ctx, input.meetingId);
    if (!data) {
      return zCatchUpStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_published', yourItems: [], estimate: null });
    }
    if (data.redacted) {
      return zCatchUpStatus.parse({ meetingId: input.meetingId, available: false, reason: 'redacted', yourItems: [], estimate: null });
    }
    const askerName = await askerDisplayName(ctx, userId);
    const yourItems = yourCatchUpItems(data.items, userId, askerName);
    const vy = await vyReason(ctx);
    if (vy === 'forbidden' || vy === 'budget' || vy === 'off' || vy === 'paused') {
      return zCatchUpStatus.parse({ meetingId: input.meetingId, available: false, reason: vy, yourItems, estimate: null });
    }
    return zCatchUpStatus.parse({ meetingId: input.meetingId, available: true, reason: null, yourItems, estimate: null });
  },
});

/** Route-only query returning published minutes and items for Vy's catch-up prompt (never transcript/draft/notes). */
const catchUpFacts = defineQuery({
  name: 'meetings.catch_up.facts',
  input: zMeetingRef,
  access: ROLES,
  // The published summary, decisions and items: an audited read like meetings.result.get and meetings.digest.facts (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<CatchUpFacts> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id === userId) throw new DomainError('FORBIDDEN', 403, 'The meeting recorder does not need a catch-up; this card is for readers');
    const data = await readPublishedForCatchUp(ctx, input.meetingId);
    if (!data) throw new DomainError('CATCH_UP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.redacted) throw new DomainError('CATCH_UP_REDACTED', 422, 'Meeting minutes contain redacted content');
    // The facts feed Vy's prompt, so the query keeps the same Vy gate as the start: a direct call cannot pass a revoked vy.use, Vy turned off, a kill switch or a spent budget (#10350).
    await assertVyForCatchUp(ctx);
    const meetingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('language')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    // Deleted since openMeeting: a 404 like openMeeting's, never a 500.
    if (!meetingRow) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    const askerName = await askerDisplayName(ctx, userId);
    return zCatchUpFacts.parse({
      meetingId: input.meetingId,
      language: meetingRow.language === 'en' ? 'en' : 'vi',
      askerName,
      summary: data.published.summary,
      decisions: data.published.decisions,
      items: data.items.map((row) => ({
        id: row.id,
        title: row.title,
        who: row.who_drafted,
        when: row.when_drafted,
        isYours: matchCatchUpItem(row, userId, askerName) !== null,
      })),
    });
  },
});

/** Starts the reader's own ephemeral Vy run under meetings.catch_up after enforcing all gates. */
const catchUpStart = defineCommand({
  name: 'meetings.catch_up.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id === userId) throw new DomainError('FORBIDDEN', 403, 'The meeting recorder does not need a catch-up; this card is for readers');
    // One start at a time per reader and meeting (#10350): a double click waits for the first to commit, and the gates below
    // are read under the lock. Taken only after openMeeting confirmed the caller reads the meeting.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.catch_up:${ctx.orgId.toLowerCase()}:${meeting.id.toLowerCase()}:${userId.toLowerCase()}`}, 0))`.execute(ctx.trx);
    const data = await readPublishedForCatchUp(ctx, input.meetingId);
    if (!data) throw new DomainError('CATCH_UP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.redacted) throw new DomainError('CATCH_UP_REDACTED', 422, 'Meeting minutes contain redacted content');
    await assertVyForCatchUp(ctx);
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: CATCH_UP_FEATURE,
      subjectType: CATCH_UP_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zCatchUpStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const catchUpCommands = [catchUpStart];
export const catchUpQueries = [catchUpStatus, catchUpFacts];
