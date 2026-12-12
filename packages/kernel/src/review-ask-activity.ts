// SPDX-License-Identifier: AGPL-3.0-only
// Google review ask send-time lock and post-delivery activity recorder (#8180):
// - Serializes concurrent review-ask sends/settlements per canonical party via a transaction-scoped advisory lock.
// - Records `engage.review_ask_sent` on the canonical party timeline ONLY after the outbound message actually
//   reaches `send_state = 'sent'` (never while queued or when delivery/suppression fails), idempotently.
import { sql } from 'kysely';
import {
  GOOGLE_REVIEW_LINK_PREFIX,
  REVIEW_ASK_ACTIVITY_KIND,
  REVIEW_ASK_COOLDOWN_DAYS,
  containsGoogleReviewLink,
} from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';

const DAY_MS = 86_400_000;

export async function lockCanonicalPartyReviewAsk(ctx: Pick<CommandContext, 'trx' | 'orgId'>, canonicalPartyId: string): Promise<void> {
  await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy_kernel.review_ask', ctx.orgId, canonicalPartyId));
}

export async function activeGooglePlaceIds(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<Set<string>> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('place_id')
    .where('org_id', '=', ctx.orgId)
    .where('provider', '=', 'google_business')
    .where('status', '=', 'active')
    .where('place_id', 'is not', null)
    .execute();
  return new Set(rows.map((r) => r.place_id).filter((id): id is string => typeof id === 'string' && id.length > 0));
}

export async function resolveCanonicalPartyForConversation(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  conversation: { party_id: string | null; identity_id: string | null },
): Promise<string | null> {
  let partyId = conversation.party_id;
  if (!partyId && conversation.identity_id) {
    const ident = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select('party_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.identity_id)
      .where('erased_at', 'is', null)
      .executeTakeFirst();
    partyId = ident?.party_id ?? null;
  }
  if (!partyId) return null;
  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!party || party.erased_at !== null) return null;
  const canonicalId = party.duplicate_of ?? party.id;
  if (canonicalId === party.id) return party.id;
  const canonical = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', canonicalId)
    .executeTakeFirst();
  return canonical && canonical.erased_at === null ? canonical.id : null;
}

export async function recordReviewAskSentIfNeeded(ctx: CommandContext, messageId: string): Promise<void> {
  const message = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(['conversation_id', 'direction', 'send_state', 'body'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', messageId)
    .executeTakeFirst();
  if (!message || message.direction !== 'out' || message.send_state !== 'sent') return;
  if (!message.body || !message.body.includes(GOOGLE_REVIEW_LINK_PREFIX)) return;

  const allowedPlaceIds = await activeGooglePlaceIds(ctx);
  if (!containsGoogleReviewLink(message.body, allowedPlaceIds)) return;

  const conversation = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(['party_id', 'identity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', message.conversation_id)
    .executeTakeFirst();
  if (!conversation) return;

  const canonicalId = await resolveCanonicalPartyForConversation(ctx, conversation);
  if (!canonicalId) return;

  await lockCanonicalPartyReviewAsk(ctx, canonicalId);
  const cooldownCutoff = new Date(ctx.now.getTime() - REVIEW_ASK_COOLDOWN_DAYS * DAY_MS);
  const alreadyRecorded = await sql<{ ok: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.party p
      JOIN ludy_kernel.activity a
        ON a.org_id = ${ctx.orgId}::uuid
       AND a.record_type = 'kernel.party'
       AND a.record_id = p.id
       AND a.kind = ${REVIEW_ASK_ACTIVITY_KIND}
       AND a.occurred_at >= ${cooldownCutoff}::timestamptz
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (COALESCE(p.duplicate_of, p.id) = ${canonicalId}::uuid OR p.company_id = ${canonicalId}::uuid)
    ) AS ok`.execute(ctx.trx);
  if (alreadyRecorded.rows[0]?.ok) return;

  await ctx.activity('kernel.party', canonicalId, REVIEW_ASK_ACTIVITY_KIND, 'Gửi lời mời đánh giá Google');
}
