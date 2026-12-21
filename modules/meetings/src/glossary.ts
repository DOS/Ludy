// SPDX-License-Identifier: AGPL-3.0-only
// The glossary an organization keeps (#4043, step 2). The contract is packages/kernel-contract/src/meeting-glossary.ts.
//
// meetings.glossary.add          an owner or admin adds a term (at most 60 terms an org, one row per term whatever the case)
// meetings.glossary.update       rewrites a term (same rules); the identity and the author stay
// meetings.glossary.remove       deletes a term (affects future glossary reads only; words already written into existing drafts or published results are not rewritten)
// meetings.glossary.list         the terms, for an owner or admin only; a member gets 403 (the database policy says the same: nobody else reads the table)
// meetings.glossary.for_meeting  the terms for the recorder's own Vy run only, sensitive (audited), reading only `term text` through ludy_meetings.glossary_for_recorder
//
// The audit row of a command carries the term's id and the number of terms, never the text (a term can be a customer's or a product's name). Step 3b reads the terms for the recorder's
// own run through a narrow definer; nothing here is exposed through MCP or HTTP for member runs.
import { sql } from 'kysely';
import {
  GLOSSARY_TERMS_MAX,
  zGlossaryAdd,
  zGlossaryDone,
  zGlossaryList,
  zGlossaryRemove,
  zGlossaryTerms,
  zGlossaryUpdate,
  zMeetingRef,
  type GlossaryTerms,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

/** Deterministic clock: a finite `ctx.now`, else the wall clock. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && Number.isFinite(ctx.now.getTime()) ? ctx.now : new Date();
}

// Only a signed-in person keeps or reads the glossary: never an MCP guest or a non-user actor.
function userOnly(actor: { type: string; userId?: string; mcp?: unknown }): string {
  if (actor.type !== 'user' || Boolean(actor.mcp)) throw new DomainError('FORBIDDEN', 403, 'Only a signed-in member can use the glossary');
  return userOf(actor);
}

// One writer at a time per org (add, update and remove share the key), so counts and term checks never race.
async function lockGlossary(trx: Trx, orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.meetings.glossary:${orgId.toLowerCase()}`}, 0))`.execute(trx);
}

// created_at / updated_at as ISO text whether the driver gave a Date or a string.
function isoOf(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString();
}

const notFound = () => new DomainError('GLOSSARY_TERM_NOT_FOUND', 404, 'Term not found');
const taken = () => new DomainError('GLOSSARY_TERM_TAKEN', 409, 'The glossary already has this term');

// An owner or admin of the org, as the caller. The database policy says the same; the command answers 403 first.
async function requireOwnerOrAdmin(trx: Trx, orgId: string, userId: string): Promise<void> {
  const row = await trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', orgId).where('user_id', '=', userId).executeTakeFirst();
  if (row?.role !== 'owner' && row?.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin keeps the glossary');
}

// A write that loses the race for a term is the unique index's refusal (23505), told to the person as the term being taken.
function termTaken(error: unknown): never {
  if (typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505') throw taken();
  throw error;
}

async function termInUse(trx: Trx, orgId: string, term: string, exceptId: string | null): Promise<boolean> {
  let q = trx.selectFrom('ludy_meetings.glossary_term').select('id').where('org_id', '=', orgId).where(sql<boolean>`pg_catalog.lower(term) = pg_catalog.lower(${term})`);
  if (exceptId !== null) q = q.where('id', '<>', exceptId);
  return (await q.executeTakeFirst()) !== undefined;
}

async function countTerms(trx: Trx, orgId: string): Promise<number> {
  const row = await trx.selectFrom('ludy_meetings.glossary_term').select(sql<string>`count(*)::text`.as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow();
  return Number(row.n);
}

export const glossaryAdd = defineCommand({
  name: 'meetings.glossary.add',
  input: zGlossaryAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input) => {
    const userId = userOnly(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);
    // Two adds at 59 terms would both pass the count: one writer at a time per org keeps the cap at 60.
    await lockGlossary(ctx.trx, ctx.orgId);
    const now = clockNow(ctx);
    const count = await countTerms(ctx.trx, ctx.orgId);
    if (count >= GLOSSARY_TERMS_MAX) throw new DomainError('GLOSSARY_MAX', 422, `An organization keeps at most ${GLOSSARY_TERMS_MAX} terms; remove one first`);
    if (await termInUse(ctx.trx, ctx.orgId, input.term, null)) throw taken();
    const row = await ctx.trx
      .insertInto('ludy_meetings.glossary_term')
      .values({ org_id: ctx.orgId, term: input.term, created_by: userId, created_at: now, updated_at: now })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch(termTaken);
    ctx.audit({ termId: row.id, termCount: count + 1 });
    return zGlossaryDone.parse({ termId: row.id });
  },
});

export const glossaryUpdate = defineCommand({
  name: 'meetings.glossary.update',
  input: zGlossaryUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'meetings.glossary_term', id: input.termId }),
  handler: async (ctx, input) => {
    const userId = userOnly(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);
    await lockGlossary(ctx.trx, ctx.orgId);
    const now = clockNow(ctx);
    const row = await ctx.trx.selectFrom('ludy_meetings.glossary_term').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.termId).forUpdate().executeTakeFirst();
    if (!row) throw notFound();
    if (await termInUse(ctx.trx, ctx.orgId, input.term, input.termId)) throw taken();
    await ctx.trx
      .updateTable('ludy_meetings.glossary_term')
      .set({ term: input.term, updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.termId)
      .execute()
      .catch(termTaken);
    ctx.audit({ termId: input.termId, termCount: await countTerms(ctx.trx, ctx.orgId) });
    return zGlossaryDone.parse({ termId: input.termId });
  },
});

export const glossaryRemove = defineCommand({
  name: 'meetings.glossary.remove',
  input: zGlossaryRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  target: (input) => ({ type: 'meetings.glossary_term', id: input.termId }),
  handler: async (ctx, input) => {
    const userId = userOnly(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);
    await lockGlossary(ctx.trx, ctx.orgId);
    const gone = await ctx.trx.deleteFrom('ludy_meetings.glossary_term').where('org_id', '=', ctx.orgId).where('id', '=', input.termId).returning('id').executeTakeFirst();
    if (!gone) throw notFound();
    ctx.audit({ termId: input.termId, termCount: await countTerms(ctx.trx, ctx.orgId) });
    return zGlossaryDone.parse({ termId: input.termId });
  },
});

export const glossaryList = defineQuery({
  name: 'meetings.glossary.list',
  input: zGlossaryList,
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<GlossaryTerms> => {
    const userId = userOnly(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.glossary_term')
      .select(['id', 'term', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy(sql`pg_catalog.lower(term)`)
      .orderBy('id')
      .limit(GLOSSARY_TERMS_MAX)
      .execute();
    return zGlossaryTerms.parse({ terms: rows.map((r) => ({ id: r.id, term: r.term, createdAt: isoOf(r.created_at), updatedAt: isoOf(r.updated_at) })) });
  },
});

export const glossaryForMeeting = defineQuery({
  name: 'meetings.glossary.for_meeting',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<{ meetingId: string; terms: string[] }> => {
    const userId = userOnly(ctx.actor);
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(clockNow(ctx)))) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read the glossary for this meeting');
    const { rows } = await sql<{ term: string }>`SELECT term FROM ludy_meetings.glossary_for_recorder(${input.meetingId}::uuid) LIMIT ${GLOSSARY_TERMS_MAX}`.execute(ctx.trx);
    const terms = rows.map((r) => r.term).filter((t): t is string => typeof t === 'string' && t.length > 0).slice(0, GLOSSARY_TERMS_MAX);
    return { meetingId: input.meetingId, terms };
  },
});

export const glossaryCommands = [glossaryAdd, glossaryUpdate, glossaryRemove];
export const glossaryQueries = [glossaryList, glossaryForMeeting];
