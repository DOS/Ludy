// SPDX-License-Identifier: AGPL-3.0-only
// Which recipients of a meeting's sent follow-up mail answered it (Meetings #6102 step 1, code only; #6299 step 2, recorder's Vy reads verified replies per action item).
// A customer's reply to the mail lands in the Inbox as a conversation of its own (the follow-up is a `mail_message`, not a conversation message, so the thread finder joins nothing); nothing stores the link to the meeting, so it is derived here, from the recipients outward so that no scan of the org's messages is needed:
//   1. the follow-up mails of this meeting that went out (`mail_message`, source meetings.followup, source_id = the meeting): the recipient address, our Message-ID header and the provider's id;
//   2. the Inbox identities of those addresses (kind email, not erased), and the email conversations of those identities;
//   3. the inbound messages of those conversations that name one of our mails: its Message-ID in the references (compared in lower case), or its Amazon SES form (SES rewrites our Message-ID to
//      the provider's id on an amazonses.com host; sesProviderIdsFromRefs reads it, the provider's id is `mail_message.provider_message_id`), and that the platform received after the mail was queued (`received_at`: the sender's own Date header is skewed or forged, so it neither orders nor dates a reply). The identity is the exact address
//      the mail went to, the rule of the thread finder ("only the thread's own customer continues it"): a reply from another alias, a forwarded mail, or a third party who learned a Message-ID matches nothing.
// In step 1 (`meetings.followup.replies`) no reply body is ever selected; in step 2 (`meetings.followup.reply_facts`) only verified, non-removed inbound bodies are read when the org's `auto_draft` switch is on, stripped of quoted history and control characters, and kept bounded. Both run in the recorder's own database context (row security), audited by meeting id.
import { randomUUID } from 'node:crypto';
import { sesProviderIdsFromRefs } from '@ludy/kernel';
import {
  FOLLOWUP_MAIL_SOURCE,
  FOLLOWUP_REPLIES_MAX,
  FOLLOWUP_REPLY_ITEMS_MAX,
  FOLLOWUP_REPLY_MESSAGES_MAX,
  FOLLOWUP_REPLY_MESSAGE_CHARS_MAX,
  followupClean,
  splitQuoted,
  zFollowupReplies,
  zFollowupReplyFacts,
  zFollowupReplyStatus,
  zMeetingRef,
  zSummaryStarted,
  type FollowupReplies,
  type FollowupReplyFacts,
  type FollowupReplyStatus,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { followupItemFingerprint } from './followup-stamp.ts';
import { vyReason } from './ask.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { openMeeting, userOf } from './transcript.ts';

const FOLLOWUP_REPLY_FEATURE = 'meetings.followup_reply';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// A mail in these states reached the person (a queued or sending one has not gone yet, so no reply can answer it; a bounced, suppressed or failed one did not arrive).
const WENT_OUT = ['sent', 'delivered', 'ambiguous'] as const;

// The most mails and the most inbound messages looked at: a meeting is sent a few times to at most FOLLOWUP_RECIPIENTS_MAX addresses each.
const MAILS_MAX = 500;
const MESSAGES_MAX = 2000;

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function clip(value: string, max: number): string {
  if (value.length <= max) return value.trim();
  const end = value.charCodeAt(max - 1) >= 0xd800 && value.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return value.slice(0, end).trim();
}

async function requireRecorder(trx: QueryContext['trx'] | CommandContext['trx'], orgId: string, meetingId: string, userId: string) {
  const meeting = await openMeeting(trx, orgId, meetingId);
  if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check follow-up replies for this meeting');
  return meeting;
}

async function hasInboxEmailAccess(trx: QueryContext['trx'] | CommandContext['trx']): Promise<boolean> {
  const access = await sql<{ ok: boolean }>`SELECT ludy_kernel.conversation_access('email', NULL::uuid, false) AS ok`.execute(trx);
  return access.rows[0]?.ok === true;
}

// The items the sent follow-up mails carried, as they stood at the send (#7191): item id -> the fingerprints of its words written into the payloads (accepting an item or publishing the minutes moves
// `updated_at` without changing a word, so the words are what is compared). `legacy` is true only when no sent mail has a stamp and some sent mail still has its payload without one (queued before the stamp
// existed): the live items stay the only basis there is, as before. A mail whose payload a retention purge dropped says nothing, and a meeting with stamped mails is judged by the stamps alone.
async function sentItemStamps(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<{ stamps: Map<string, Set<string>>; legacy: boolean }> {
  const mails = await trx
    .selectFrom('ludy_kernel.mail_message')
    .select('payload')
    .where('org_id', '=', orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('status', 'in', [...WENT_OUT])
    .where('to_address', 'is not', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(MAILS_MAX)
    .execute();
  const stamps = new Map<string, Set<string>>();
  let unstamped = false;
  for (const mail of mails) {
    const payload: unknown = mail.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const stamp = (payload as Record<string, unknown>).stamp;
    if (!Array.isArray(stamp)) {
      unstamped = true;
      continue;
    }
    for (const entry of stamp as unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { id, fp } = entry as Record<string, unknown>;
      if (typeof id !== 'string' || typeof fp !== 'string') continue;
      const seen = stamps.get(id) ?? new Set<string>();
      seen.add(fp);
      stamps.set(id, seen);
    }
  }
  return { stamps, legacy: unstamped && stamps.size === 0 };
}

async function isConversationAutoDraftEnabled(ctx: Pick<QueryContext, 'query'>): Promise<boolean> {
  const res = await ctx.query<{ autoDraft: boolean }>('kernel.conversation.auto_draft', {});
  return res.status === 'ok' && res.value.autoDraft === true;
}

interface SentMail {
  to_address: string;
  message_id_header: string;
  provider: string | null;
  provider_message_id: string | null;
  created_at: Date;
  // What the mail said of each item at the send (item id -> fingerprint), or null for a mail sent before the stamp existed (#7508).
  stamp: ReadonlyMap<string, string> | null;
}

// The stamp a mail's payload carries (#7191): the fingerprint of each item's words as they were sent.
function stampOfPayload(payload: unknown): Map<string, string> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const stamp = (payload as Record<string, unknown>).stamp;
  if (!Array.isArray(stamp)) return null;
  const out = new Map<string, string>();
  for (const entry of stamp as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, fp } = entry as Record<string, unknown>;
    if (typeof id === 'string' && typeof fp === 'string') out.set(id, fp);
  }
  return out;
}

async function loadFollowupMailAndIdentities(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
): Promise<{
  addresses: string[];
  inboxAccess: boolean;
  sent: SentMail[];
  addressOfIdentity: Map<string, string>;
  firstMailAt: Date | null;
  idKeys: string[];
  sesPatterns: string[];
}> {
  const mails = await trx
    .selectFrom('ludy_kernel.mail_message')
    .select(['to_address', 'message_id_header', 'provider', 'provider_message_id', 'created_at', 'payload'])
    .where('org_id', '=', orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('status', 'in', [...WENT_OUT])
    // The retention worker nulls the address of an old mail; such a mail names no one.
    .where('to_address', 'is not', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(MAILS_MAX)
    .execute();
  const sent: SentMail[] = mails.flatMap((m) =>
    m.to_address === null
      ? []
      : [
          {
            to_address: m.to_address.toLowerCase(),
            message_id_header: m.message_id_header,
            provider: m.provider,
            provider_message_id: m.provider_message_id,
            created_at: m.created_at,
            stamp: stampOfPayload(m.payload),
          },
        ],
  );
  const addresses = [...new Set(sent.map((m) => m.to_address))].sort().slice(0, FOLLOWUP_REPLIES_MAX);
  if (addresses.length === 0) {
    return { addresses, inboxAccess: true, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [] };
  }

  // The Inbox's own row security hides email threads from a member who may not read them (owner and admin, or the permission to read direct conversations): ask it, and say so
  // rather than answer "no reply" from a lookup that could see nothing.
  if (!(await hasInboxEmailAccess(trx))) {
    return { addresses, inboxAccess: false, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [] };
  }

  // The Inbox identities of the recipients: the exact address decides, never a name or a subject. At most FOLLOWUP_REPLIES_MAX of them, so the message read below has a short IN list.
  const identities = await trx
    .selectFrom('ludy_kernel.conversation_identity')
    .select(['id', 'external_user_id'])
    .where('org_id', '=', orgId)
    .where('provider', '=', 'email')
    .where('erased_at', 'is', null)
    .where('external_user_id', 'in', addresses)
    .execute();
  if (identities.length === 0) {
    return { addresses, inboxAccess: true, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [] };
  }

  const addressOfIdentity = new Map(identities.map((i) => [i.id, i.external_user_id.toLowerCase()]));
  const firstMailAt = new Date(Math.min(...sent.map((m) => m.created_at.getTime())));
  const idKeys = [...new Set(sent.map((m) => m.message_id_header.trim().toLowerCase()))];
  const sesPatterns = [
    ...new Set(
      sent.flatMap((m) =>
        m.provider === 'ses' && m.provider_message_id !== null ? [`^<${escapeRegex(m.provider_message_id.toLowerCase())}@([a-z0-9-]+\\.)?amazonses\\.com>$`] : [],
      ),
    ),
  ];

  return { addresses, inboxAccess: true, sent, addressOfIdentity, firstMailAt, idKeys, sesPatterns };
}

// The sent mail a reply answers (#7508): the newest one that went to this address before the reply and whose Message-ID the reply names (or the SES form of it). A reply answers one mail, so what it may speak to
// is what that mail carried, not what any mail of the meeting carried.
function answeredMail(
  sent: readonly SentMail[],
  address: string,
  receivedAt: Date,
  emailRefs: readonly string[],
): SentMail | undefined {
  const refs = new Set(emailRefs.map((r) => r.trim().toLowerCase()));
  const sesIds = new Set(sesProviderIdsFromRefs([...emailRefs]));
  let answered: SentMail | undefined;
  for (const mail of sent) {
    if (mail.to_address !== address || mail.created_at.getTime() > receivedAt.getTime()) continue;
    const names = refs.has(mail.message_id_header.trim().toLowerCase()) || (mail.provider === 'ses' && mail.provider_message_id !== null && sesIds.has(mail.provider_message_id));
    if (names && (answered === undefined || mail.created_at.getTime() >= answered.created_at.getTime())) answered = mail;
  }
  return answered;
}

function matchesSentMail(sent: readonly SentMail[], address: string, receivedAt: Date, emailRefs: readonly string[]): boolean {
  return answeredMail(sent, address, receivedAt, emailRefs) !== undefined;
}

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
      await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);

      const loaded = await loadFollowupMailAndIdentities(ctx.trx, ctx.orgId, input.meetingId);
      const unanswered = (inboxAccess: boolean) =>
        zFollowupReplies.parse({ meetingId: input.meetingId, recipients: loaded.addresses.map((address) => ({ address, repliedAt: null, conversationId: null })), unverified: 0, inboxAccess });
      if (!loaded.inboxAccess) return unanswered(false);
      if (loaded.addressOfIdentity.size === 0 || loaded.firstMailAt === null) return unanswered(true);

      // No body column: the text of a reply is not read here.
      const messages = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message as m')
        .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
        .select(['m.conversation_id', 'm.received_at', 'm.email_refs', 'm.sender_verified', 'c.identity_id'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.direction', '=', 'in')
        .where('c.kind', '=', 'email')
        .where('c.identity_id', 'in', [...loaded.addressOfIdentity.keys()])
        .where('m.received_at', '>=', loaded.firstMailAt)
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.unnest(m.email_refs) AS r(x)
                                WHERE pg_catalog.lower(pg_catalog.btrim(r.x)) = ANY (${loaded.idKeys}::text[])
                                   OR pg_catalog.lower(pg_catalog.btrim(r.x)) ~ ANY (${loaded.sesPatterns}::text[]))`,
        )
        .orderBy('m.received_at', 'desc')
        .limit(messagesMax)
        .execute();

      const latest = new Map<string, { at: Date; conversationId: string }>();
      let unverified = 0;
      for (const message of messages) {
        const address = message.identity_id === null ? undefined : loaded.addressOfIdentity.get(message.identity_id);
        if (address === undefined) continue;
        if (!matchesSentMail(loaded.sent, address, message.received_at, message.email_refs)) continue;
        if (message.sender_verified !== true) {
          unverified += 1;
          continue;
        }
        const seen = latest.get(address);
        if (seen === undefined || message.received_at.getTime() >= seen.at.getTime()) latest.set(address, { at: message.received_at, conversationId: message.conversation_id });
      }

      return zFollowupReplies.parse({
        meetingId: input.meetingId,
        recipients: loaded.addresses.map((address) => {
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

export const followupReplyStatus = defineQuery({
  name: 'meetings.followup.reply_status',
  input: zMeetingRef,
  access: EDITORS,
  handler: async (ctx, input): Promise<FollowupReplyStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: false, reason: 'not_recorder' });
    }
    if (!isSummaryEnabled()) {
      return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: false, reason: 'off' });
    }
    if (!(await hasInboxEmailAccess(ctx.trx))) {
      return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: false, reason: 'no_inbox_access' });
    }
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: false, reason: 'auto_draft_off' });
    }
    // The member's right to work with Vy, the kill switches and the budget, as the other Vy boxes of Meetings say them (#7197): the click would be refused by reply_start, so the button is not offered.
    const blocked = await vyReason(ctx);
    if (blocked !== null) return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: false, reason: blocked });
    return zFollowupReplyStatus.parse({ meetingId: input.meetingId, enabled: true, reason: null });
  },
});

function followupReplyFactsQuery(messagesMax: number) {
  return defineQuery({
    name: 'meetings.followup.reply_facts',
    input: zMeetingRef,
    access: EDITORS,
    sensitive: true,
    target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
    handler: async (ctx, input): Promise<FollowupReplyFacts> => {
      const userId = userOf(ctx.actor);
      await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);
      const meetingRow = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select('language')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirstOrThrow();
      const language = meetingRow.language === 'en' ? 'en' : 'vi';

      if (!(await isConversationAutoDraftEnabled(ctx))) {
        throw new DomainError('FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 422, 'AI reading customer messages is turned off for this organization');
      }

      if (!(await hasInboxEmailAccess(ctx.trx))) {
        return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: false, items: [], replies: [] });
      }

      const rawItems = await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select(['id', 'title', 'who_drafted', 'when_drafted'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'published')
        .where('status', 'in', ['suggested', 'accepted'])
        .orderBy('transcript_seconds')
        .orderBy('created_at')
        .orderBy('id')
        .limit(FOLLOWUP_REPLY_ITEMS_MAX)
        .execute();

      // A reply answers the mail, so it is judged only against an item that still stands as the mail carried it (#7191): an item edited, or added, after the send is left out, and an old OK is never read
      // as an OK to the new text. A mail with no stamp (legacy) keeps the live items as the only basis.
      const sent = await sentItemStamps(ctx.trx, ctx.orgId, input.meetingId);
      const carried = sent.legacy ? rawItems : rawItems.filter((row) => sent.stamps.get(row.id)?.has(followupItemFingerprint(row)) === true);

      const fingerprintOf = new Map(carried.map((row) => [row.id, followupItemFingerprint(row)] as const));
      const items = carried.flatMap((row) => {
        const title = clip(followupClean(row.title, true), 300);
        if (title === '') return [];
        return [
          {
            id: row.id,
            title,
            who: clip(followupClean(row.who_drafted ?? '', true), 120),
            when: clip(followupClean(row.when_drafted ?? '', true), 120),
          },
        ];
      });
      if (items.length === 0) {
        return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: true, items: [], replies: [] });
      }

      const loaded = await loadFollowupMailAndIdentities(ctx.trx, ctx.orgId, input.meetingId);
      if (!loaded.inboxAccess) {
        return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: false, items: [], replies: [] });
      }
      if (loaded.addressOfIdentity.size === 0 || loaded.firstMailAt === null) {
        return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: true, items, replies: [] });
      }

      const messages = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message as m')
        .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
        .select(['m.id', 'm.conversation_id', 'm.received_at', 'm.email_refs', 'm.body', 'c.identity_id'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.direction', '=', 'in')
        .where('m.sender_verified', '=', true)
        .where('m.platform_removed_at', 'is', null)
        .where('c.kind', '=', 'email')
        .where('c.identity_id', 'in', [...loaded.addressOfIdentity.keys()])
        .where('m.received_at', '>=', loaded.firstMailAt)
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.unnest(m.email_refs) AS r(x)
                                WHERE pg_catalog.lower(pg_catalog.btrim(r.x)) = ANY (${loaded.idKeys}::text[])
                                   OR pg_catalog.lower(pg_catalog.btrim(r.x)) ~ ANY (${loaded.sesPatterns}::text[]))`,
        )
        .orderBy('m.received_at', 'desc')
        .orderBy('m.id', 'desc')
        .limit(messagesMax)
        .execute();

      const replies: FollowupReplyFacts['replies'] = [];
      for (const message of messages) {
        if (replies.length >= FOLLOWUP_REPLY_MESSAGES_MAX) break;
        const address = message.identity_id === null ? undefined : loaded.addressOfIdentity.get(message.identity_id);
        if (address === undefined) continue;
        const mail = answeredMail(loaded.sent, address, message.received_at, message.email_refs);
        if (mail === undefined) continue;
        // The items the answered mail carried as they stand now (#7508); a mail with no stamp restricts nothing. A reply to a mail that carried none of them has nothing to say about them and is not read.
        const carries = mail.stamp === null ? undefined : items.filter((item) => mail.stamp?.get(item.id) === fingerprintOf.get(item.id)).map((item) => item.id);
        if (carries !== undefined && carries.length === 0) continue;
        const fresh = clip(followupClean(splitQuoted(message.body).fresh, false), FOLLOWUP_REPLY_MESSAGE_CHARS_MAX);
        if (fresh === '') continue;
        replies.push({
          id: message.id,
          conversationId: message.conversation_id,
          address,
          receivedAt: message.received_at.toISOString(),
          text: fresh,
          ...(carries !== undefined ? { carries } : {}),
        });
      }

      return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: true, items, replies });
    },
  });
}

export const followupReplyFacts = followupReplyFactsQuery(MESSAGES_MAX);

export const followupReplyStart = defineCommand({
  name: 'meetings.followup.reply_start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);
    if (!(await hasInboxEmailAccess(ctx.trx))) {
      throw new DomainError('FOLLOWUP_REPLY_NO_INBOX', 403, 'You do not have permission to read customer email threads');
    }
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 422, 'AI reading customer messages is turned off for this organization');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: FOLLOWUP_REPLY_FEATURE,
      subjectType: FOLLOWUP_REPLY_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const followupReplyCommands = [followupReplyStart];
export const followupReplyQueries = [followupReplies, followupReplyStatus, followupReplyFacts];
