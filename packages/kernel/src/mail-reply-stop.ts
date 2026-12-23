// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply (#12178, slice S6 of docs/plan/meetings-followup-email.md): `kernel.mail.reply_stop`, run by the inbound mail worker as the system for a customer's reply that the Inbox
// has taken in. The follow-up mail carries no unsubscribe link or token, so what makes a stop real is the reply itself:
//   - the reply's text is a stop of the closed set (`isFollowupStopReply`, checked here again whatever the caller says), and it is no auto-reply;
//   - the reply answers, in its In-Reply-To (the direct parent, never an older mail of the thread), a follow-up mail of THIS org (`source` meetings.followup, one that went out) addressed to the very address that wrote:
//     the Message-ID, or the SES form of it;
//   - the receiving server vouched for the sender (`verified`), as for the campaign replies of #9834: a sender it did not vouch for may be anyone writing as the customer.
// Then the address is put on the org's suppression list with the narrow scope `followup` (it stops the follow-up email alone: an invoice or a quote still goes), pointing at the mail it answers; every later follow-up to it
// is recorded as suppressed and never queued. Nothing else changes: an address that is not on the list is not touched, a second reply adds nothing (the live row is unique) and a stop that a person lifted is not made
// again by the same mail. The Inbox thread of the reply carries an automatic note, so the recorder sees that a stop was applied, or that one was read and could not be applied (the sender is not verified) and the address
// can be added by hand. The audit row holds ids only.
import { sql } from 'kysely';
import { z } from 'zod';
import { FOLLOWUP_MAIL_SOURCE, CONVERSATION_BODY_MAX, isFollowupStopReply } from '@ludy/kernel-contract';
import { defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { sesProviderIdsFromRefs } from './conversations.ts';
import { mailAddressHash } from './mail.ts';

// The mails a stop reply may answer: the sources of follow-up mail that carries the line "reply to stop". A mail source is added here only when its mail says so.
export const REPLY_STOP_SOURCES: readonly string[] = [FOLLOWUP_MAIL_SOURCE];
// A mail that reached the person (a queued or sending one has not gone yet, so no reply can answer it; a bounced, suppressed or failed one did not arrive).
const WENT_OUT = ['sent', 'delivered', 'ambiguous'];

export type ReplyStopOutcome = 'applied' | 'already' | 'not_stop' | 'unverified' | 'auto_reply' | 'no_mail';

// The automatic note a stop leaves in the thread (a reader sees it is not a person's): what happened, in both languages. It names the follow-up mail's sender as its author because a note has a person for author; the
// text says it is automatic.
export const REPLY_STOP_NOTE_APPLIED = '[Tự động] Người nhận đã trả lời xin dừng thư theo dõi; thư theo dõi tới địa chỉ này đã dừng. / [Automatic] The recipient replied to stop follow-up emails; they are stopped for this address.';
export const REPLY_STOP_NOTE_UNVERIFIED =
  '[Tự động] Thư trả lời này có vẻ xin dừng thư theo dõi nhưng chưa xác minh được người gửi nên chưa áp dụng. Nếu đúng, hãy tự thêm địa chỉ vào danh sách chặn. / [Automatic] This reply looks like a request to stop follow-up emails, but the sender could not be verified, so nothing was applied. If it is genuine, add the address to the suppression list by hand.';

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
      const noteId = await leaveNote(ctx, mail.created_by, input.replyMessageId, REPLY_STOP_NOTE_UNVERIFIED);
      ctx.audit({ message_id: mail.id, ...(noteId ? { note_id: noteId } : {}), outcome: 'unverified' });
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
    const noteId = added ? await leaveNote(ctx, mail.created_by, input.replyMessageId, REPLY_STOP_NOTE_APPLIED) : null;
    ctx.audit({ message_id: mail.id, ...(added ? { suppression_id: added.id } : {}), ...(noteId ? { note_id: noteId } : {}), outcome: added ? 'applied' : 'already' });
    return { outcome: added ? 'applied' : 'already' };
  },
});

// The automatic note in the thread of the reply, once per text (a redelivery of the reply does not add it again). No thread, or a mail with no sender on record, leaves no note: the suppression stands without it.
async function leaveNote(ctx: CommandContext, author: string | null, replyMessageId: string, body: string): Promise<string | null> {
  if (author === null) return null;
  // The author must still be a member (a person who left leaves no note: the suppression stands without it).
  const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('user_id', '=', author).limit(1).executeTakeFirst();
  if (!member) return null;
  const message = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select('conversation_id')
    .where('org_id', '=', ctx.orgId)
    .where('external_message_id', '=', replyMessageId)
    .where('direction', '=', 'in')
    .limit(1)
    .executeTakeFirst();
  if (!message) return null;
  const present = await ctx.trx
    .selectFrom('ludy_kernel.conversation_note')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', message.conversation_id)
    .where('body', '=', body)
    .limit(1)
    .executeTakeFirst();
  if (present) return null;
  const note = await ctx.trx
    .insertInto('ludy_kernel.conversation_note')
    .values({ org_id: ctx.orgId, conversation_id: message.conversation_id, author_user_id: author, body, created_at: ctx.now })
    .returning('id')
    .executeTakeFirstOrThrow();
  return note.id;
}

export const mailReplyStopCommands = [replyStopMail];
