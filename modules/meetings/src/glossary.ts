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
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode } from './transcript.ts';

type Trx = QueryContext['trx'];

const ERROR_CAUSE_MAX_DEPTH = 8;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');

const notFound = () => new DomainError('GLOSSARY_TERM_NOT_FOUND', 404, 'Term not found');
const taken = () => new DomainError('GLOSSARY_TERM_TAKEN', 409, 'The glossary already has this term');

// Only a signed-in person keeps or reads the glossary: never an MCP guest or a non-user actor.
function userOnly(actor: { type: string; userId?: string; mcp?: unknown }): string {
  if (actor.type !== 'user' || ('mcp' in actor && Boolean(actor.mcp)) || typeof actor.userId !== 'string' || actor.userId.trim() === '') {
    throw new DomainError('FORBIDDEN', 403, 'Only a signed-in member can use the glossary');
  }
  return actor.userId;
}

function canonicalUuid(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Canonical case-folded advisory lock key serializing glossary mutations per organization. */
export function glossaryOrgLockKey(orgId: string): string {
  return `crove.meetings.glossary:${canonicalUuid(orgId)}`;
}

async function acquireGlossaryOrgLock(trx: Trx, orgId: string): Promise<void> {
  const key = glossaryOrgLockKey(orgId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

function safeIsoFallback(fallback: Date): string {
  if (fallback instanceof Date) {
    try {
      const ms = fallback.getTime();
      if (Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS) {
        return fallback.toISOString();
      }
    } catch {
      // fall through to current valid instant
    }
  }
  return new Date().toISOString();
}

/** Formats a Date or ISO timestamp string within 4-digit ISO years (0001..9999), falling back to `fallback` on malformed values. */
export function formatGlossaryTimestamp(value: unknown, fallback: Date): string {
  if (value instanceof Date) {
    try {
      const ms = value.getTime();
      if (Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS) {
        return value.toISOString();
      }
    } catch {
      // fall through to fallback
    }
    return safeIsoFallback(fallback);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') {
      const parsed = new Date(trimmed);
      const ms = parsed.getTime();
      if (Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS) {
        return parsed.toISOString();
      }
    }
  }
  return safeIsoFallback(fallback);
}

// An owner or admin of the org, as the caller. The database policy says the same; the command answers 403 first.
async function requireOwnerOrAdmin(trx: Trx, orgId: string, userId: string): Promise<void> {
  const row = await trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', orgId).where('user_id', '=', userId).executeTakeFirst();
  if (row?.role !== 'owner' && row?.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin keeps the glossary');
}

/** True when an error (or its nested `cause` chain, bounded to depth 8 and cycle-safe) carries Postgres unique violation code `23505`. */
export function isUniqueViolationError(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth <= ERROR_CAUSE_MAX_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (visited.has(current)) return false;
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    let code: unknown;
    try {
      code = candidate.code;
    } catch {
      code = undefined;
    }
    if (code === '23505') return true;
    try {
      current = candidate.cause;
    } catch {
      return false;
    }
  }
  return false;
}

// A write that loses the race for a term is the unique index's refusal (23505), told to the person as the term being taken.
function termTaken(error: unknown): never {
  if (isUniqueViolationError(error)) throw taken();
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
    // Serialize glossary mutations per org so concurrent adds/updates/removes keep the cap at 60 and audit termCount accurately.
    await acquireGlossaryOrgLock(ctx.trx, ctx.orgId);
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
    await acquireGlossaryOrgLock(ctx.trx, ctx.orgId);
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
    await acquireGlossaryOrgLock(ctx.trx, ctx.orgId);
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
    const now = clockNow(ctx);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.glossary_term')
      .select(['id', 'term', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy(sql`pg_catalog.lower(term)`)
      .orderBy('id')
      .limit(GLOSSARY_TERMS_MAX)
      .execute();
    const terms: GlossaryTerms['terms'] = [];
    for (const r of rows) {
      if (terms.length >= GLOSSARY_TERMS_MAX) break;
      const term = typeof r.term === 'string' ? stripUnsafeUnicode(r.term) : '';
      if (term === '') continue;
      terms.push({
        id: r.id,
        term,
        createdAt: formatGlossaryTimestamp(r.created_at, now),
        updatedAt: formatGlossaryTimestamp(r.updated_at, now),
      });
    }
    return zGlossaryTerms.parse({ terms });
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
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (canonicalUuid(meeting.recorder_user_id) !== canonicalUuid(userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read the glossary for this meeting');
    }
    const { rows } = await sql<{ term: string }>`SELECT term FROM ludy_meetings.glossary_for_recorder(${input.meetingId}::uuid) LIMIT ${GLOSSARY_TERMS_MAX}`.execute(ctx.trx);
    const terms: string[] = [];
    for (const r of rows) {
      if (terms.length >= GLOSSARY_TERMS_MAX) break;
      const cleaned = typeof r.term === 'string' ? stripUnsafeUnicode(r.term) : '';
      if (cleaned === '') continue;
      terms.push(cleaned);
    }
    return { meetingId: input.meetingId, terms };
  },
});

export const glossaryCommands = [glossaryAdd, glossaryUpdate, glossaryRemove];
export const glossaryQueries = [glossaryList, glossaryForMeeting];
