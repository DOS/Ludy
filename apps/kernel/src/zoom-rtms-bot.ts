// SPDX-License-Identifier: AGPL-3.0-only
// The doorbell's two calls into the bot session (L4b-6, #7112, ADR-0052; design note docs/plan/meetings-bot-rtms-wiring.md). Each is one SECURITY DEFINER function of the database for the API login with no org in
// the context; the database does the matching and the checks, and this file only hands it what the signed notice said:
//   - ringBotSession: ludy_meetings.bot_rtms_ring binds a started stream to the ONE waiting bot session that Ludy asked Zoom to stream for that operator (the recorder's own Zoom connection), once per stream. The org,
//     the meeting and the recorder come only from the matched session row, never from the notice. It binds nothing when no session, or more than one, matches. The billing entitlement is enforced where the grant is
//     redeemed (exchangeBotGrant in auth-bot.ts calls entitledTo before a session token is issued), never here: no org is known at this point.
//   - endBotSession: ludy_meetings.bot_rtms_end ends the session (and its capture) bound to a stream that Zoom says stopped, was interrupted or hit its limit. It has no app gate on purpose: an ended stream always ends.
// Neither logs, audits or returns an address, an id or an operator: the answer is a count.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { toDomainError } from '@ludy/kernel-runtime';
import type { ZoomRtmsStarted, ZoomRtmsStreamEndedEvent } from './zoom-rtms-doorbell.ts';

// The end events as the definer names them.
export function endKindOf(event: string): 'stopped' | 'interrupted' | 'limited' | null {
  if (event.endsWith('.rtms_stopped')) return 'stopped';
  if (event.endsWith('.rtms_interrupted')) return 'interrupted';
  if (event === 'rtms.concurrency_limited') return 'limited';
  return null;
}

// How many sessions the notice bound: 1, or 0 for every refusal alike (no match, several matches, a stream already bound, an address or a time that is not acceptable).
export async function ringBotSession(db: Db, started: ZoomRtmsStarted): Promise<number> {
  try {
    const { rows } = await sql<{ n: number | string }>`
      SELECT ludy_meetings.bot_rtms_ring(${started.operatorId}::text, ${started.meetingUuid}::text, ${started.streamId}::text, ${started.serverUrls}::text[], ${started.eventTs}::text) AS n`.execute(db);
    return Number(rows[0]?.n ?? 0);
  } catch (error) {
    throw toDomainError(error);
  }
}

// How many sessions the notice ended.
export async function endBotSession(db: Db, ended: ZoomRtmsStreamEndedEvent): Promise<number> {
  const kind = endKindOf(ended.event);
  if (kind === null) return 0;
  try {
    const { rows } = await sql<{ n: number | string }>`
      SELECT ludy_meetings.bot_rtms_end(${ended.meetingUuid}::text, ${ended.streamId}::text, ${kind}::text) AS n`.execute(db);
    return Number(rows[0]?.n ?? 0);
  } catch (error) {
    throw toDomainError(error);
  }
}
