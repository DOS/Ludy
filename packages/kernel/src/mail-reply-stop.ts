// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply (#12178, slice S6 of docs/plan/meetings-followup-email.md): `kernel.mail.reply_stop`, run by the inbound mail worker as the system for a customer's reply that the Inbox
// has taken in. The follow-up mail carries no unsubscribe link or token, so what makes a stop real is the reply itself:
//   - the reply's first line is a stop word of the closed set (`isFollowupStopReply`, checked here again whatever the caller says), and it is no auto-reply;
//   - the receiving server vouched for the sender (`verified`), as for the campaign replies of #9834: a sender it did not vouch for may be anyone writing as the customer;
//   - the reply names, in its In-Reply-To or References, a follow-up mail of THIS org (`source` meetings.followup, one that went out) addressed to the very address that wrote: the Message-ID, or the SES form of it.
// Then the address is put on the org's suppression list (scope 'all', reason 'unsubscribe_all', pointing at the mail it answers), the same list a hard bounce or a hand-added address uses, so every later follow-up
// to it is recorded as suppressed and never queued. Nothing else changes: an address that is not on the list is not touched, and a second reply adds nothing (the live row is unique). The audit row holds ids only.
import { sql } from 'kysely';
import { z } from 'zod';
import { EMAIL_REFS_MAX, FOLLOWUP_MAIL_SOURCE, CONVERSATION_BODY_MAX, isFollowupStopReply } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { sesProviderIdsFromRefs } from './conversations.ts';
import { mailAddressHash } from './mail.ts';

// The mails a stop reply may answer: the sources of follow-up mail that carries the line "reply to stop". A mail source is added here only when its mail says so.
export const REPLY_STOP_SOURCES: readonly string[] = [FOLLOWUP_MAIL_SOURCE];
// A mail that reached the person (a queued or sending one has not gone yet, so no reply can answer it; a bounced, suppressed or failed one did not arrive).
const WENT_OUT = ['sent', 'delivered', 'ambiguous'];

export type ReplyStopOutcome = 'applied' | 'already' | 'not_stop' | 'unverified' | 'auto_reply' | 'no_mail';

export const replyStopMail = defineCommand({
  name: 'kernel.mail.reply_stop',
  input: z.strictObject({
    // The address that wrote the reply (the Inbox's contact of the mail).
    sender: z.email().max(320),
    // In-Reply-To and References of the reply, as the Inbox read them.
    refs: z.array(z.string().min(1).max(998)).max(EMAIL_REFS_MAX),
    // The body of the reply; only its first line of the sender's own words is read.
    text: z.string().max(CONVERSATION_BODY_MAX),
    verified: z.boolean(),
    autoReply: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ outcome: ReplyStopOutcome }> => {
    if (!input.verified) return { outcome: 'unverified' };
    if (input.autoReply) return { outcome: 'auto_reply' };
    if (!isFollowupStopReply(input.text)) return { outcome: 'not_stop' };
    const lowerRefs = [...new Set(input.refs.map((r) => r.trim().toLowerCase()).filter((r) => r !== ''))];
    const sesIds = sesProviderIdsFromRefs(input.refs.map((r) => r.trim()));
    if (lowerRefs.length === 0 && sesIds.length === 0) return { outcome: 'no_mail' };
    const senderHash = await mailAddressHash(ctx, input.sender);
    let mail: { id: string; to_hash: string } | undefined;
    if (lowerRefs.length > 0) {
      const { rows } = await sql<{ id: string; to_hash: string }>`
        SELECT id, to_hash
        FROM ludy_kernel.mail_message
        WHERE org_id = ${ctx.orgId}::uuid
          AND source = ANY(${[...REPLY_STOP_SOURCES]}::text[])
          AND status = ANY(${WENT_OUT}::text[])
          AND to_hash = ${senderHash}
          AND message_id_header IS NOT NULL
          AND pg_catalog.lower(message_id_header) = ANY(${lowerRefs}::text[])
        ORDER BY created_at DESC, id DESC
        LIMIT 1`.execute(ctx.trx);
      mail = rows[0];
    }
    if (!mail && sesIds.length > 0) {
      const { rows } = await sql<{ id: string; to_hash: string }>`
        SELECT id, to_hash
        FROM ludy_kernel.mail_message
        WHERE org_id = ${ctx.orgId}::uuid
          AND source = ANY(${[...REPLY_STOP_SOURCES]}::text[])
          AND status = ANY(${WENT_OUT}::text[])
          AND to_hash = ${senderHash}
          AND provider = 'ses'
          AND provider_message_id IS NOT NULL
          AND provider_message_id = ANY(${sesIds}::text[])
        ORDER BY created_at DESC, id DESC
        LIMIT 1`.execute(ctx.trx);
      mail = rows[0];
    }
    if (!mail) return { outcome: 'no_mail' };
    // The 32-bucket suppression lock first, as `kernel.mail.event.record` and the personal-data erase take it (the same order: bucket, then mail): an erase of this address cannot interleave with the row below.
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          'ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || ((('x' || pg_catalog.left(${mail.to_hash}, 2))::bit(8)::int) & 31)::text,
          0
        )
      )
    `.execute(ctx.trx);
    const added = await ctx.trx
      .insertInto('ludy_kernel.mail_suppression')
      .values({
        org_id: ctx.orgId,
        to_hash: mail.to_hash,
        scope: 'all',
        reason: 'unsubscribe_all',
        source_message_id: mail.id,
        created_at: sql<Date>`pg_catalog.clock_timestamp()`,
      })
      .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ message_id: mail.id, ...(added ? { suppression_id: added.id } : {}), outcome: added ? 'applied' : 'already' });
    return { outcome: added ? 'applied' : 'already' };
  },
});

export const mailReplyStopCommands = [replyStopMail];
