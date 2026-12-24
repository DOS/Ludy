// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply (#12178, slice S6 of docs/plan/meetings-followup-email.md): `kernel.mail.reply_stop`, run by the inbound mail worker as the system for a customer's reply that the Inbox
// has taken in. The follow-up mail carries no unsubscribe link or token, so what makes a stop real is the reply itself:
//   - the reply's text is a stop of the closed set (`isFollowupStopReply`, checked here again whatever the caller says), and it is no auto-reply;
//   - the reply answers, in its In-Reply-To (the direct parent, never an older mail of the thread), a follow-up mail of THIS org (`source` meetings.followup, one that went out) addressed to the very address that wrote:
//     the Message-ID, or the SES form of it;
//   - the receiving server vouched for the sender (`verified`), as for the campaign replies of #9834: a sender it did not vouch for may be anyone writing as the customer.
// Then the address is put on the org's suppression list with the narrow scope `followup` (it stops the follow-up email on the kernel send path, so an invoice or a quote by mail still goes; the Email module's campaign, audience and sequence readers still read any live row as a block until #12195), pointing at the mail it answers; every later follow-up to it
// is recorded as suppressed and never queued. Nothing else changes: an address that is not on the list is not touched, a second reply adds nothing (the live row is unique) and a stop that a person lifted is not made
// again by the same mail. The sender of the follow-up mail (the recorder) is told by a notification that opens the Inbox thread of the reply: a stop was applied, or one was read and could not be applied (the sender is not verified), so
// the address can be added by hand. The notification holds ids and the outcome only, once per reply. The audit row holds ids only.
import { sql } from 'kysely';
import { z } from 'zod';
import { FOLLOWUP_STOP_KIND, SUPPRESSION_SCOPE_SOURCES, CONVERSATION_BODY_MAX, isFollowupStopReply } from '@ludy/kernel-contract';
import { defineCommand, sha256Hex, type CommandContext } from '@ludy/kernel-runtime';
import { sesProviderIdsFromRefs } from './conversations.ts';
import { mailAddressHash } from './mail.ts';
import { notifyMembers } from './notifications.ts';

// The mails a stop reply may answer: the sources of follow-up mail that carries the line "reply to stop". A mail source is added here only when its mail says so.
export const REPLY_STOP_SOURCES: readonly string[] = SUPPRESSION_SCOPE_SOURCES.followup;
// A mail that reached the person (a queued or sending one has not gone yet, so no reply can answer it; a bounced, suppressed or failed one did not arrive).
// A spam report (`complained`) is a mail that reached the person too: asking to stop after reporting it is still a stop.
const WENT_OUT = ['sent', 'delivered', 'ambiguous', 'complained'];

export type ReplyStopOutcome = 'applied' | 'already' | 'not_stop' | 'unverified' | 'auto_reply' | 'no_mail';

export const replyStopMail = defineCommand({
  name: 'kernel.mail.reply_stop',
  input: z.strictObject({
    // The address that wrote the reply (the Inbox's contact of the mail).
    sender: z.email().max(320),
    // The In-Reply-To of the reply, as the Inbox read it: the one mail it answers.
    inReplyTo: z.string().min(1).max(998),
    // The Message-ID of the reply itself, to find its thread.
    replyMessageId: z.string().min(1).max(998),
    // The body of the reply; only its first line of the sender's own words is read.
    text: z.string().max(CONVERSATION_BODY_MAX),
    verified: z.boolean(),
    autoReply: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ outcome: ReplyStopOutcome }> => {
    if (input.autoReply) return { outcome: 'auto_reply' };
    if (!isFollowupStopReply(input.text)) return { outcome: 'not_stop' };
    const parent = input.inReplyTo.trim();
    const lowerParent = parent.toLowerCase();
    const sesIds = sesProviderIdsFromRefs([parent]);
    const senderHash = await mailAddressHash(ctx, input.sender);
    let mail: { id: string; to_hash: string; created_by: string | null } | undefined;
    {
      const { rows } = await sql<{ id: string; to_hash: string; created_by: string | null }>`
        SELECT id, to_hash, created_by
        FROM ludy_kernel.mail_message
        WHERE org_id = ${ctx.orgId}::uuid
          AND source = ANY(${[...REPLY_STOP_SOURCES]}::text[])
          AND status = ANY(${WENT_OUT}::text[])
          AND to_hash = ${senderHash}
          AND (
            (message_id_header IS NOT NULL AND pg_catalog.lower(message_id_header) = ${lowerParent})
            OR (provider = 'ses' AND provider_message_id IS NOT NULL AND provider_message_id = ANY(${sesIds}::text[]))
          )
        ORDER BY created_at DESC, id DESC
        LIMIT 1`.execute(ctx.trx);
      mail = rows[0];
    }
    if (!mail) return { outcome: 'no_mail' };
    // A stop the receiving server did not vouch for is not applied, and the thread says so: the recorder may add the address by hand.
    if (!input.verified) {
      const told = await tellSender(ctx, mail.created_by, input.replyMessageId, input.sender, 'unverified');
      ctx.audit({ message_id: mail.id, outcome: 'unverified', told });
      return { outcome: 'unverified' };
    }
    // The 32-bucket suppression lock first, as `kernel.mail.event.record` and the personal-data erase take it (the same order: bucket, then mail): an erase of this address cannot interleave with the row below.
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
          'ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || ((('x' || pg_catalog.left(${mail.to_hash}, 2))::bit(8)::int) & 31)::text,
          0
        )
      )
    `.execute(ctx.trx);
    // A person lifted the stop that this very mail made: the same mail does not make it again (a new stop reply to a newer mail does).
    const lifted = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', '=', mail.to_hash)
      .where('scope', '=', 'followup')
      .where('source_message_id', '=', mail.id)
      .where('lifted_at', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    if (lifted) {
      ctx.audit({ message_id: mail.id, outcome: 'already' });
      return { outcome: 'already' };
    }
    const added = await ctx.trx
      .insertInto('ludy_kernel.mail_suppression')
      .values({
        org_id: ctx.orgId,
        to_hash: mail.to_hash,
        scope: 'followup',
        // `manual`, not `unsubscribe_all`: that reason reads as a global opt-out to the Email consent rules, and this row stops one email only. An owner or admin can lift it in the suppression list.
        reason: 'manual',
        source_message_id: mail.id,
        created_at: sql<Date>`pg_catalog.clock_timestamp()`,
      })
      .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    const told = added ? await tellSender(ctx, mail.created_by, input.replyMessageId, input.sender, 'applied') : 0;
    ctx.audit({ message_id: mail.id, ...(added ? { suppression_id: added.id } : {}), outcome: added ? 'applied' : 'already', told });
    return { outcome: added ? 'applied' : 'already' };
  },
});

// Tells the sender of the follow-up mail (once per reply and outcome: the key is a hash of the reply's Message-ID) with a notification that opens the thread of the reply. The text is fixed in the app and holds no address, no
// word of the reply and no title; the detail is the outcome. Not told: a sender no longer a member, a reply with no thread (the notification then has nothing to open). `unverified` is sent even to a member who turned the kind off, because
// the address waits on them. Returns how many were told.
async function tellSender(ctx: CommandContext, author: string | null, replyMessageId: string, replySender: string, outcome: 'applied' | 'unverified'): Promise<number> {
  if (author === null) return 0;
  // The thread is found by the reply's Message-ID AND its sender: the same Message-ID written by another address (a forged one, a copy) opens no thread of this stop.
  const { rows } = await sql<{ conversation_id: string }>`
    SELECT m.conversation_id
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation_identity i ON i.org_id = m.org_id AND i.id = m.author_identity_id
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.external_message_id = ${replyMessageId}
       AND m.direction = 'in'
       AND i.provider = 'email'
       AND pg_catalog.lower(i.external_user_id) = ${replySender.trim().toLowerCase()}
     LIMIT 1`.execute(ctx.trx);
  const message = rows[0];
  if (!message) return 0;
  return notifyMembers(ctx, {
    kind: FOLLOWUP_STOP_KIND,
    users: [author],
    key: `followup_stop:${sha256Hex(replyMessageId).slice(0, 32)}:${outcome}`,
    subject: { type: 'kernel.conversation', id: message.conversation_id },
    detail: { outcome },
    required: outcome === 'unverified',
  });
}

export const mailReplyStopCommands = [replyStopMail];
