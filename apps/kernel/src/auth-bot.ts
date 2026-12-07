// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's credentials on the HTTP edge (L4b-3, issue #6081, ADR-0052).
//
// The bot never holds a member's session. The recorder starts it with a click (meetings.bot.start), which shows ONE capture grant once: 32 random bytes, only its SHA-256 kept. The bot trades that grant, once, for a
// session token (POST /api/bot/exchange): 32 random bytes shown once to the bot, again only its SHA-256 kept, good for the longest run a meeting takes pieces for. It sends every audio piece with that token
// (POST /api/bot/chunk). The token is not the recorder's: the request runs as the recorder's own user actor carrying a `bot` facet that the runtime restricts to the one command meetings.bot.chunk, for the
// session's own meeting, and nothing else (no read, no other command, no query).
//   - Only hashes reach the database; the grant and the token are never logged, stored or audited. A refusal is `null` for every reason alike (unknown, spent, expired, another meeting, the recorder gone), so
//     nothing tells one from another.
//   - Both definers answer the API login with no member context (ludy_meetings.bot_grant_exchange, ludy_meetings.bot_session_verify); the command checks the session again in its own transaction.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { UserActor } from '@ludy/kernel-runtime';
import { DomainError, entitledTo, toDomainError } from '@ludy/kernel-runtime';

// 32 random bytes, base64url: 43 characters, the same shape as the grant of meetings.bot.start.
export const BOT_SECRET_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hashBotSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function newBotToken(): { value: string; hash: string } {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: hashBotSecret(value) };
}

// The bearer token of a request, or null when the header is missing or is not one of ours (the shape is checked before anything reaches the database).
export function botTokenOf(authorization: string | undefined): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '');
  return match?.[1] ?? null;
}

export interface BotSessionFacts {
  orgId: string;
  sessionId: string;
  meetingId: string;
  userId: string;
}

export interface BotExchanged extends BotSessionFacts {
  token: string;
  expiresAt: string;
}

export interface BotBilling {
  entitlements(orgId: string): Promise<readonly string[]>;
}

// The grant is for an org whose billing no longer has the meetings entitlement: thrown inside the exchange's transaction so that the transaction rolls back (the grant stays unspent), and caught outside it as the one refusal.
class BotNotEntitled extends Error {}

// The billing read inside the exchange's transaction is bounded: the grant's row stays locked and a connection stays held until it answers, so a billing service that hangs must not hold them (#7094): after this long the read is
// an error, the transaction rolls back and the grant is unspent. An entitlement read is a small lookup that answers in milliseconds.
export const BOT_BILLING_TIMEOUT_MS = 3_000;
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the billing read timed out')), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// Trades a grant and the meeting it was issued for into a session token, once. null for every refusal alike. The grant and the token reach SQL only as SHA-256 hashes.
// The exchange and the entitlement check are one transaction (#7092): the org of a grant is known only once the grant is found, and finding it spends it, so an org that is not entitled rolls the spend back and the grant
// (and its waiting session) stay exactly as they were, to be exchanged once the entitlement returns. The statement that spends the grant is still one UPDATE under a row lock, so concurrent exchanges keep one winner.
export async function exchangeBotGrant(db: Db, grant: unknown, meetingId: unknown, billing: BotBilling, billingTimeoutMs: number = BOT_BILLING_TIMEOUT_MS): Promise<BotExchanged | null> {
  if (typeof grant !== 'string' || !BOT_SECRET_FORMAT.test(grant) || typeof meetingId !== 'string' || !UUID_FORMAT.test(meetingId)) return null;
  const token = newBotToken();
  try {
    return await db.transaction().execute(async (trx) => {
      const { rows } = await sql<{ org_id: string; session_id: string; meeting_id: string; recorder_user_id: string; token_expires_at: Date | string }>`
        SELECT org_id, session_id, meeting_id, recorder_user_id, token_expires_at
          FROM ludy_meetings.bot_grant_exchange(${hashBotSecret(grant)}::text, ${meetingId}::uuid, ${token.hash}::text)`.execute(trx);
      const row = rows[0];
      if (!row) return null;
      const entitlements = await withTimeout(billing.entitlements(row.org_id), billingTimeoutMs);
      if (!entitledTo(entitlements, 'meetings')) throw new BotNotEntitled();
      return {
        token: token.value,
        orgId: row.org_id,
        sessionId: row.session_id,
        meetingId: row.meeting_id,
        userId: row.recorder_user_id,
        expiresAt: new Date(row.token_expires_at).toISOString(),
      };
    });
  } catch (error) {
    if (error instanceof BotNotEntitled) return null;
    throw toDomainError(error);
  }
}

// The session a bearer token belongs to, while it is in good standing, or null for every refusal alike.
export async function verifyBotToken(db: Db, token: string, billing: BotBilling): Promise<BotSessionFacts | null> {
  if (!BOT_SECRET_FORMAT.test(token)) return null;
  try {
    const { rows } = await sql<{ org_id: string; session_id: string; meeting_id: string; recorder_user_id: string }>`
      SELECT org_id, session_id, meeting_id, recorder_user_id FROM ludy_meetings.bot_session_verify(${hashBotSecret(token)}::text)`.execute(db);
    const row = rows[0];
    if (!row) return null;
    const entitlements = await billing.entitlements(row.org_id);
    if (!entitledTo(entitlements, 'meetings')) return null;
    return { orgId: row.org_id, sessionId: row.session_id, meetingId: row.meeting_id, userId: row.recorder_user_id };
  } catch (error) {
    throw toDomainError(error);
  }
}

// A refusal the bot's command raised inside its transaction, because the recorder left or was disabled, the session ended or the facet was refused between the edge's check and the org context, is answered as the edge
// answers: the one 401 body, counted as a refusal. A 401 or 403 says nothing more (which check failed is never told); every other error (a closed meeting, a full capture, a busy upload) keeps its own answer.
export function isBotRefusal(error: unknown): boolean {
  return error instanceof DomainError && (error.status === 401 || error.status === 403);
}

// One piece in flight per session: a second one is a retry racing its own first, and is answered busy.
export const BOT_PIECES_IN_FLIGHT_PER_SESSION = 1;

// The actor of a verified bot session: the recorder's own user actor with the bot facet and nothing else (no Supabase session, no extension token, no MCP grant).
export function botActorOf(facts: BotSessionFacts): UserActor {
  return { type: 'user', userId: facts.userId, aal: 'aal1', bot: { sessionId: facts.sessionId, meetingId: facts.meetingId } };
}
