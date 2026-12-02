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

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The query with its message cap as a parameter: production uses MESSAGES_MAX; a database test builds one with a tiny cap to show that the references filter, not the cap, decides which messages are read.
export function followupRepliesQuery(messagesMax: number) {
  return defineQuery({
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
        .select(['to_address', 'message_id_header', 'provider', 'provider_message_id', 'created_at'])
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
      // rather than answer "no reply" from a lookup that could see nothing. The policy's own function is asked with no channel connection, as an email thread has none, so a member whose
      // channel access is limited to named connections fails closed here too: the same "cannot read" answer, never a false "no reply".
      const access = await sql<{ ok: boolean }>`SELECT ludy_kernel.conversation_access('email', NULL::uuid, false) AS ok`.execute(ctx.trx);
      const unanswered = (inboxAccess: boolean) => zFollowupReplies.parse({ meetingId: input.meetingId, recipients: addresses.map((address) => ({ address, repliedAt: null, conversationId: null })), unverified: 0, inboxAccess });
      if (access.rows[0]?.ok !== true) return unanswered(false);

      // The Inbox identities of the recipients: the exact address decides, never a name or a subject. At most FOLLOWUP_REPLIES_MAX of them, so the message read below has a short IN list.
      const identities = await ctx.trx
        .selectFrom('ludy_kernel.conversation_identity')
        .select(['id', 'external_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'email')
        .where('erased_at', 'is', null)
        .where('external_user_id', 'in', addresses)
        .execute();
      if (identities.length === 0) return unanswered(true);
      const addressOfIdentity = new Map(identities.map((i) => [i.id, i.external_user_id.toLowerCase()]));

      // The inbound messages of those identities' email conversations after the first mail went out that NAME one of our mails: the filter on the references runs in SQL, before the cap, so a flood of
      // other mail (spoofed senders, a customer who writes often) can never push a real reply out of the window. The Message-ID is compared in lower case; the SES form is the provider's id on an
      // amazonses.com host, built into a pattern only for mails the SES provider sent. TypeScript checks the match again, mail by mail, below. No body column: the text of a reply is not read here.
      const firstMailAt = new Date(Math.min(...sent.map((m) => m.created_at.getTime())));
      const idKeys = [...new Set(sent.map((m) => m.message_id_header.trim().toLowerCase()))];
      const sesPatterns = [...new Set(sent.flatMap((m) => (m.provider === 'ses' && m.provider_message_id !== null ? [`^<${escapeRegex(m.provider_message_id.toLowerCase())}@([a-z0-9-]+\\.)?amazonses\\.com>$`] : [])))];
      const messages = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message as m')
        .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
        .select(['m.conversation_id', 'm.received_at', 'm.email_refs', 'm.sender_verified', 'c.identity_id'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.direction', '=', 'in')
        .where('c.kind', '=', 'email')
        .where('c.identity_id', 'in', [...addressOfIdentity.keys()])
        .where('m.received_at', '>=', firstMailAt)
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.unnest(m.email_refs) AS r(x)
                                WHERE pg_catalog.lower(pg_catalog.btrim(r.x)) = ANY (${idKeys}::text[])
                                   OR pg_catalog.lower(pg_catalog.btrim(r.x)) ~ ANY (${sesPatterns}::text[]))`,
        )
        .orderBy('m.received_at', 'desc')
        .limit(messagesMax)
        .execute();

      const latest = new Map<string, { at: Date; conversationId: string }>();
      let unverified = 0;
      for (const message of messages) {
        const address = message.identity_id === null ? undefined : addressOfIdentity.get(message.identity_id);
        if (address === undefined) continue;
        const refs = new Set(message.email_refs.map((r) => r.trim().toLowerCase()));
        const sesIds = new Set(sesProviderIdsFromRefs(message.email_refs));
        // One of our mails to this very address, queued before the reply was sent, that the reply names.
        const answered = sent.some(
          (mail) =>
            mail.to_address === address &&
            mail.created_at.getTime() <= message.received_at.getTime() &&
            (refs.has(mail.message_id_header.trim().toLowerCase()) || (mail.provider === 'ses' && mail.provider_message_id !== null && sesIds.has(mail.provider_message_id))),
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
}

export const followupReplies = followupRepliesQuery(MESSAGES_MAX);

export const followupReplyQueries = [followupReplies];
