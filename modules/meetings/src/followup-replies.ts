// SPDX-License-Identifier: AGPL-3.0-only
// Which recipients of a meeting's sent follow-up mail answered it (Meetings #6102, step 1 of proposal 4 on #932): code only, no AI, the recorder's alone. A customer's reply to the mail lands in the Inbox as a
// conversation of its own (the follow-up is a `mail_message`, not a conversation message, so the thread finder joins nothing); nothing stores the link to the meeting, so it is derived here, from the recipients
// outward so that no scan of the org's messages is needed:
//   1. the follow-up mails of this meeting that went out (`mail_message`, source meetings.followup, source_id = the meeting): the recipient address, our Message-ID header and the provider's id;
//   2. the Inbox identities of those addresses (kind email, not erased), and the email conversations of those identities;
//   3. the inbound messages of those conversations that name one of our mails: its Message-ID in the references (compared in lower case), or its Amazon SES form (SES rewrites our Message-ID to
//      the provider's id on an amazonses.com host; sesProviderIdsFromRefs reads it, the provider's id is `mail_message.provider_message_id`), and that the platform received after the mail was queued (`received_at`: the sender's own Date header is skewed or forged, so it neither orders nor dates a reply). The identity is the exact address
//      the mail went to, the rule of the thread finder ("only the thread's own customer continues it"): a reply from another alias, a forwarded mail, or a third party who learned a Message-ID matches nothing.
// A reply counts as the recipient's only when the receiving server vouched for its sender (`conversation_message.sender_verified`); an unverified one is counted and never listed or linked. The columns read are
// ids, times, the references and the verified flag: the text of a reply is never selected. Read in the recorder's own database context (row security), a sensitive read audited by meeting id.
import { sesProviderIdsFromRefs } from '@ludy/kernel';
import { FOLLOWUP_MAIL_SOURCE, FOLLOWUP_REPLIES_MAX, zFollowupReplies, zMeetingRef, type FollowupReplies } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { openMeeting, userOf } from './transcript.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// A mail in these states reached the person (a queued or sending one has not gone yet, so no reply can answer it; a bounced, suppressed or failed one did not arrive).
const WENT_OUT = ['sent', 'delivered', 'ambiguous'] as const;

// The most mails and the most inbound messages looked at: a meeting is sent a few times to at most FOLLOWUP_RECIPIENTS_MAX addresses each.
const MAILS_MAX = 500;
const MESSAGES_MAX = 2000;

export const followupReplies = defineQuery({
  name: 'meetings.followup.replies',
  input: zMeetingRef,
  access: EDITORS,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<FollowupReplies> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can see who answered its follow-up');

    const mails = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['to_address', 'message_id_header', 'provider_message_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('source', '=', FOLLOWUP_MAIL_SOURCE)
      .where('source_id', '=', input.meetingId)
      .where('status', 'in', [...WENT_OUT])
      // The retention worker nulls the address of an old mail; such a mail names no one.
      .where('to_address', 'is not', null)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MAILS_MAX)
      .execute();
    const sent = mails.flatMap((m) => (m.to_address === null ? [] : [{ ...m, to_address: m.to_address.toLowerCase() }]));
    const addresses = [...new Set(sent.map((m) => m.to_address))].sort().slice(0, FOLLOWUP_REPLIES_MAX);
    if (addresses.length === 0) return zFollowupReplies.parse({ meetingId: input.meetingId, recipients: [], unverified: 0, inboxAccess: true });

    // The Inbox's own row security hides email threads from a member who may not read them (owner and admin, or the permission to read direct conversations): ask it, and say so
    // rather than answer "no reply" from a lookup that could see nothing.
    const access = await sql<{ ok: boolean }>`SELECT ludy_kernel.conversation_access('email', NULL::uuid, false) AS ok`.execute(ctx.trx);
    const unanswered = (inboxAccess: boolean) => zFollowupReplies.parse({ meetingId: input.meetingId, recipients: addresses.map((address) => ({ address, repliedAt: null, conversationId: null })), unverified: 0, inboxAccess });
    if (access.rows[0]?.ok !== true) return unanswered(false);

    // The Inbox identities of the recipients, and their email conversations: the exact address decides, never a name or a subject.
    const identities = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['id', 'external_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'email')
      .where('erased_at', 'is', null)
      .where('external_user_id', 'in', addresses)
      .execute();
    const addressOfIdentity = new Map(identities.map((i) => [i.id, i.external_user_id.toLowerCase()]));
    const conversations =
      identities.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_kernel.conversation')
            .select(['id', 'identity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('kind', '=', 'email')
            .where('identity_id', 'in', [...addressOfIdentity.keys()])
            .execute();
    const addressOfConversation = new Map(conversations.flatMap((c) => (c.identity_id !== null && addressOfIdentity.has(c.identity_id) ? [[c.id, addressOfIdentity.get(c.identity_id) as string] as const] : [])));

    // The inbound messages of those conversations after the first mail went out. No body column: the text of a reply is not read here.
    const firstMailAt = new Date(Math.min(...sent.map((m) => m.created_at.getTime())));
    const messages =
      addressOfConversation.size === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_kernel.conversation_message')
            .select(['conversation_id', 'received_at', 'email_refs', 'sender_verified'])
            .where('org_id', '=', ctx.orgId)
            .where('direction', '=', 'in')
            .where('conversation_id', 'in', [...addressOfConversation.keys()])
            .where('received_at', '>=', firstMailAt)
            .orderBy('received_at', 'desc')
            .limit(MESSAGES_MAX)
            .execute();

    const latest = new Map<string, { at: Date; conversationId: string }>();
    let unverified = 0;
    for (const message of messages) {
      const address = addressOfConversation.get(message.conversation_id);
      if (address === undefined) continue;
      const refs = new Set(message.email_refs.map((r) => r.trim().toLowerCase()));
      const sesIds = new Set(sesProviderIdsFromRefs(message.email_refs));
      // One of our mails to this very address, queued before the reply was sent, that the reply names.
      const answered = sent.some(
        (mail) =>
          mail.to_address === address &&
          mail.created_at.getTime() <= message.received_at.getTime() &&
          (refs.has(mail.message_id_header.trim().toLowerCase()) || (mail.provider_message_id !== null && sesIds.has(mail.provider_message_id))),
      );
      if (!answered) continue;
      if (message.sender_verified !== true) {
        unverified += 1;
        continue;
      }
      const seen = latest.get(address);
      if (seen === undefined || message.received_at.getTime() >= seen.at.getTime()) latest.set(address, { at: message.received_at, conversationId: message.conversation_id });
    }

    return zFollowupReplies.parse({
      meetingId: input.meetingId,
      recipients: addresses.map((address) => {
        const reply = latest.get(address);
        return { address, repliedAt: reply ? reply.at.toISOString() : null, conversationId: reply ? reply.conversationId : null };
      }),
      unverified,
      inboxAccess: true,
    });
  },
});

export const followupReplyQueries = [followupReplies];
