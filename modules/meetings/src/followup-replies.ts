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
import { SENT_STATES } from './followup.ts';
import { openMeeting, userOf } from './transcript.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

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
      .where('status', 'in', [...SENT_STATES])
      .orderBy('created_at')
      .orderBy('id')
      .limit(MAILS_MAX)
      .execute();
    const addresses = [...new Set(mails.map((m) => m.to_address.toLowerCase()))].sort().slice(0, FOLLOWUP_REPLIES_MAX);
    if (addresses.length === 0) return zFollowupReplies.parse({ meetingId: input.meetingId, recipients: [], unverified: 0 });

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
    const firstMailAt = mails[0]?.created_at ?? new Date(0);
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
            .orderBy('received_at')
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
      const answered = mails.some(
        (mail) =>
          mail.to_address.toLowerCase() === address &&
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
    });
  },
});

export const followupReplyQueries = [followupReplies];
