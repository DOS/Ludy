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
  EMAIL_PROVIDER,
  FOLLOWUP_MAIL_SOURCE,
  FOLLOWUP_REPLIES_MAX,
  FOLLOWUP_REPLY_ITEMS_MAX,
  FOLLOWUP_REPLY_MESSAGES_MAX,
  FOLLOWUP_REPLY_MESSAGE_CHARS_MAX,
  followupClean,
  freshOfReply,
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
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { lockMeeting, openMeeting, userOf } from './transcript.ts';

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

// Whether the caller may read the org's email threads in Hộp thư. The database's own rule (`conversation_access`) answers per channel connection: owners and admins always, a member who holds the permission to
// read direct conversations when no channel limit is set for them, and a member LIMITED to some channels only for those. A limited member is false for a NULL connection, yet reads the threads of the email
// connection they were given (#7510), so the probe asks about the org's email connection too, never the other way round: it widens nothing the row security would not show.
async function hasInboxEmailAccess(trx: QueryContext['trx'] | CommandContext['trx'], orgId: string): Promise<boolean> {
  const access = await sql<{ ok: boolean }>`
    SELECT (ludy_kernel.conversation_access('email', NULL::uuid, false)
            OR EXISTS (SELECT 1 FROM ludy_kernel.channel_connection c
                        WHERE c.org_id = ${orgId}::uuid AND c.provider = ${EMAIL_PROVIDER} AND c.status <> 'revoked'
                          AND ludy_kernel.conversation_access('email', c.id, false))) AS ok`.execute(trx);
  return access.rows[0]?.ok === true;
}

type MailStampKind = 'stamped' | 'legacy' | 'purged';

// What a sent follow-up mail carried as its items stood at the send (#7191, #7508): item id -> the fingerprint of its words written into the payload.
// A mail whose payload a retention purge dropped is 'purged' and says nothing; a pre-stamp mail whose payload still exists without `stamp` is 'legacy'; a stamped mail is 'stamped'.
function readFollowupStamp(payload: unknown): { stampKind: MailStampKind; stamp: ReadonlyMap<string, string> } {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { stampKind: 'purged', stamp: new Map() };
  }
  const raw = (payload as Record<string, unknown>).stamp;
  if (!Array.isArray(raw)) {
    return { stampKind: 'legacy', stamp: new Map() };
  }
  const stamp = new Map<string, string>();
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, fp } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || typeof fp !== 'string') continue;
    stamp.set(id, fp);
  }
  return { stampKind: 'stamped', stamp };
}

async function isConversationAutoDraftEnabled(ctx: Pick<QueryContext, 'query'>): Promise<boolean> {
  try {
    const res = await ctx.query<{ autoDraft: boolean }>('kernel.conversation.auto_draft', {});
    return res.status === 'ok' && res.value.autoDraft === true;
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
      return false;
    }
    throw error;
  }
}

interface SentMail {
  to_address: string;
  message_id_header: string;
  provider: string | null;
  provider_message_id: string | null;
  created_at: Date;
  stampKind: MailStampKind;
  stamp: ReadonlyMap<string, string>;
}

async function loadFollowupMailAndIdentities(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  includePayload = false,
): Promise<{
  addresses: string[];
  inboxAccess: boolean;
  sent: SentMail[];
  addressOfIdentity: Map<string, string>;
  firstMailAt: Date | null;
  idKeys: string[];
  sesPatterns: string[];
  // Sent mails of this meeting past the MAILS_MAX newest, which are not read (0 when none).
  mailsCut: number;
}> {
  const wentOut = trx
    .selectFrom('ludy_kernel.mail_message')
    .where('org_id', '=', orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('status', 'in', [...WENT_OUT])
    // The retention worker nulls the address of an old mail; such a mail names no one.
    .where('to_address', 'is not', null);
  // The newest MAILS_MAX mails are read (#7629): a reply answers a recent mail far more often than the first one a meeting was sent with, and the ones left out are counted, so the panel can say so. The rows come
  // back newest first and are turned around below, as the match scans `sent` from the latest mail backwards.
  const baseQuery = wentOut.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(MAILS_MAX);

  const emptyStamp: ReadonlyMap<string, string> = new Map();
  const newestFirst: Array<{ to_address: string | null; message_id_header: string; provider: string | null; provider_message_id: string | null; created_at: Date; payload?: unknown }> = includePayload
    ? await baseQuery.select(['to_address', 'message_id_header', 'provider', 'provider_message_id', 'created_at', 'payload']).execute()
    : await baseQuery.select(['to_address', 'message_id_header', 'provider', 'provider_message_id', 'created_at']).execute();
  const allSent: SentMail[] = newestFirst
    .reverse()
    .flatMap((m) => {
      const toAddress = m.to_address?.trim().toLowerCase() ?? '';
      if (toAddress === '') return [];
      return [
        {
          to_address: toAddress,
          message_id_header: m.message_id_header,
          provider: m.provider,
          provider_message_id: m.provider_message_id,
          created_at: m.created_at,
          ...(includePayload ? readFollowupStamp(m.payload) : { stampKind: 'legacy' as const, stamp: emptyStamp }),
        },
      ];
    });
  // The mails past the cap are counted only when the cap was reached (one more query then, as for the items).
  let mailsCut = 0;
  if (newestFirst.length >= MAILS_MAX) {
    const total = await wentOut.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirst();
    mailsCut = Math.max(0, Number(total?.n ?? 0) - newestFirst.length);
  }
  const addresses = [...new Set(allSent.map((m) => m.to_address))].sort().slice(0, FOLLOWUP_REPLIES_MAX);
  const keptAddressSet = new Set(addresses);
  const sent = allSent.filter((m) => keptAddressSet.has(m.to_address));

  // The Inbox's own row security hides email threads from a member who may not read them (owner and admin, or the permission to read direct conversations): ask it, and say so
  // rather than answer "no reply" from a lookup that could see nothing (even when no follow-up mails exist yet).
  const inboxAccess = await hasInboxEmailAccess(trx, orgId);
  if (!inboxAccess || addresses.length === 0) {
    return { addresses, inboxAccess, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [], mailsCut };
  }

  const idKeys = [...new Set(sent.map((m) => m.message_id_header.trim().toLowerCase()).filter(Boolean))];
  const sesPatterns = [
    ...new Set(
      sent.flatMap((m) => {
        const providerId = m.provider_message_id?.trim().toLowerCase() ?? '';
        return m.provider === 'ses' && providerId !== ''
          ? [`^<${escapeRegex(providerId)}@([a-z0-9-]+\\.)?amazonses\\.com>$`]
          : [];
      }),
    ),
  ];
  if (idKeys.length === 0 && sesPatterns.length === 0) {
    return { addresses, inboxAccess: true, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [], mailsCut };
  }

  // The Inbox identities of the recipients: the exact address (trimmed, case-insensitive) decides, never a name or a subject. At most FOLLOWUP_REPLIES_MAX of them, so the message read below has a short list.
  const identities = await trx
    .selectFrom('ludy_kernel.conversation_identity')
    .select(['id', 'external_user_id'])
    .where('org_id', '=', orgId)
    .where('provider', '=', 'email')
    .where('erased_at', 'is', null)
    .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(external_user_id)) = ANY (${addresses}::text[])`)
    .execute();
  if (identities.length === 0) {
    return { addresses, inboxAccess: true, sent, addressOfIdentity: new Map(), firstMailAt: null, idKeys: [], sesPatterns: [], mailsCut };
  }

  const addressOfIdentity = new Map(identities.map((i) => [i.id, i.external_user_id.trim().toLowerCase()]));
  const firstMailAt = new Date(Math.min(...sent.map((m) => m.created_at.getTime())));

  return { addresses, inboxAccess: true, sent, addressOfIdentity, firstMailAt, idKeys, sesPatterns, mailsCut };
}

// `sent` is ordered by created_at ASC, id ASC: scanning in reverse returns the latest sent mail whose Message-ID or SES provider id the reply references (#7508).
function matchedSentMail(
  sent: readonly SentMail[],
  address: string,
  receivedAt: Date,
  emailRefs: readonly string[],
): SentMail | null {
  const trimmedRefs = emailRefs.map((r) => r.trim()).filter(Boolean);
  const refs = new Set(trimmedRefs.map((r) => r.toLowerCase()));
  const sesIds = new Set(sesProviderIdsFromRefs(trimmedRefs).map((id) => id.toLowerCase()));
  const receivedMs = receivedAt.getTime();
  for (let i = sent.length - 1; i >= 0; i -= 1) {
    const mail = sent[i]!;
    if (mail.to_address !== address || mail.created_at.getTime() > receivedMs) continue;
    const messageId = mail.message_id_header.trim().toLowerCase();
    const providerId = mail.provider_message_id?.trim().toLowerCase() ?? '';
    if (
      (messageId !== '' && refs.has(messageId)) ||
      (mail.provider === 'ses' && providerId !== '' && sesIds.has(providerId))
    ) {
      return mail;
    }
  }
  return null;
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
      if (loaded.addressOfIdentity.size === 0 || loaded.firstMailAt === null || (loaded.idKeys.length === 0 && loaded.sesPatterns.length === 0)) return unanswered(true);

      // No body column: the text of a reply is not read here.
      const messages = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message as m')
        .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
        .select(['m.conversation_id', 'm.received_at', 'm.email_refs', 'm.sender_verified', 'c.identity_id'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.direction', '=', 'in')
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

      const latest = new Map<string, { at: Date; conversationId: string }>();
      let unverified = 0;
      for (const message of messages) {
        const address = message.identity_id === null ? undefined : loaded.addressOfIdentity.get(message.identity_id);
        if (address === undefined) continue;
        if (matchedSentMail(loaded.sent, address, message.received_at, message.email_refs) === null) continue;
        if (message.sender_verified !== true) {
          unverified += 1;
          continue;
        }
        const seen = latest.get(address);
        if (seen === undefined || message.received_at.getTime() > seen.at.getTime()) latest.set(address, { at: message.received_at, conversationId: message.conversation_id });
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
    if (!(await hasInboxEmailAccess(ctx.trx, ctx.orgId))) {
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

      if (!(await hasInboxEmailAccess(ctx.trx, ctx.orgId))) {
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

      // Items past the cap are not read; the panel says how many were left out (#7509), so a "No word yet" is never read as covering them.
      let itemsCut = 0;
      if (rawItems.length >= FOLLOWUP_REPLY_ITEMS_MAX) {
        const total = await ctx.trx
          .selectFrom('ludy_meetings.action_item')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('stage', '=', 'published')
          .where('status', 'in', ['suggested', 'accepted'])
          .executeTakeFirst();
        itemsCut = Math.max(0, Number(total?.n ?? 0) - rawItems.length);
      }
      // What the caps left out is carried on every answer from here on (#7511), also when there is nothing to check: "nothing to check" must not hide that items past the cap were not looked at.
      // The sent mails past the newest MAILS_MAX are counted the same way (#7629): a reply to one of them is not looked for.
      let mailsCut = 0;
      const finish = (items: FollowupReplyFacts['items'], replies: FollowupReplyFacts['replies'], repliesCut = 0): FollowupReplyFacts =>
        zFollowupReplyFacts.parse({
          meetingId: input.meetingId,
          language,
          inboxAccess: true,
          items,
          replies,
          ...(itemsCut > 0 ? { itemsCut } : {}),
          ...(repliesCut > 0 ? { repliesCut } : {}),
          ...(mailsCut > 0 ? { mailsCut } : {}),
        });

      const candidates = rawItems.flatMap((row) => {
        const title = clip(followupClean(row.title, true), 300);
        if (title === '') return [];
        return [
          {
            id: row.id,
            title,
            who: clip(followupClean(row.who_drafted ?? '', true), 120),
            when: clip(followupClean(row.when_drafted ?? '', true), 120),
            fp: followupItemFingerprint(row),
          },
        ];
      });
      if (candidates.length === 0) {
        return finish([], []);
      }

      const loaded = await loadFollowupMailAndIdentities(ctx.trx, ctx.orgId, input.meetingId, true);
      mailsCut = loaded.mailsCut;
      if (!loaded.inboxAccess) {
        return zFollowupReplyFacts.parse({ meetingId: input.meetingId, language, inboxAccess: false, items: [], replies: [] });
      }
      if (loaded.addressOfIdentity.size === 0 || loaded.firstMailAt === null || (loaded.idKeys.length === 0 && loaded.sesPatterns.length === 0)) {
        return finish([], []);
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

      // A reply answers the specific sent mail it references, so it is judged only against items that mail carried as they currently stand (#7191, #7508).
      // A legacy mail (no stamp in payload) keeps the live items only when no stamped mail exists for the meeting; a purged mail carries nothing.
      const anyStamped = loaded.sent.some((m) => m.stampKind === 'stamped');
      const matchedReplies: Array<{
        id: string;
        conversationId: string;
        address: string;
        receivedAt: string;
        receivedAtMs: number;
        text: string;
        itemIds: string[];
        clipped?: true;
      }> = [];
      for (const message of messages) {
        const address = message.identity_id === null ? undefined : loaded.addressOfIdentity.get(message.identity_id);
        if (address === undefined) continue;
        const matched = matchedSentMail(loaded.sent, address, message.received_at, message.email_refs);
        if (matched === null) continue;
        const cleaned = followupClean(freshOfReply(message.body), false);
        const fresh = clip(cleaned, FOLLOWUP_REPLY_MESSAGE_CHARS_MAX);
        if (fresh === '') continue;
        // Longer than the read: the model sees the first part only, so a retraction after it is never seen (#7623).
        const clipped = cleaned.length > FOLLOWUP_REPLY_MESSAGE_CHARS_MAX;
        let carriedIds: string[];
        if (matched.stampKind === 'stamped') {
          carriedIds = candidates.filter((item) => matched.stamp.get(item.id) === item.fp).map((item) => item.id);
        } else if (matched.stampKind === 'legacy') {
          carriedIds = anyStamped ? [] : candidates.map((item) => item.id);
        } else {
          carriedIds = [];
        }
        matchedReplies.push({
          id: message.id,
          conversationId: message.conversation_id,
          address,
          receivedAt: message.received_at.toISOString(),
          receivedAtMs: message.received_at.getTime(),
          text: fresh,
          itemIds: carriedIds,
          ...(clipped ? { clipped: true as const } : {}),
        });
      }

      const oldestItemMsByAddress = new Map<string, number>();
      for (const reply of matchedReplies) {
        if (reply.itemIds.length === 0) continue;
        const prev = oldestItemMsByAddress.get(reply.address);
        if (prev === undefined || reply.receivedAtMs < prev) {
          oldestItemMsByAddress.set(reply.address, reply.receivedAtMs);
        }
      }
      if (oldestItemMsByAddress.size === 0) {
        return finish([], []);
      }

      // Keep replies that carry at least one current item, plus any strictly newer reply from the same address (with itemIds: []) so newerReplyOfSameAddress still sees a newer retraction.
      // Never include an item-carrying reply without every strictly newer reply of that address, and never waste a cap slot on an orphan itemIds: [] reply with no chosen older item-carrying reply (#7509, #10227).
      const eligible = matchedReplies.filter(
        (reply) =>
          reply.itemIds.length > 0 ||
          reply.receivedAtMs > (oldestItemMsByAddress.get(reply.address) ?? Number.POSITIVE_INFINITY),
      );

      const repliesByAddress = new Map<string, typeof eligible>();
      for (const reply of eligible) {
        const list = repliesByAddress.get(reply.address);
        if (list) list.push(reply);
        else repliesByAddress.set(reply.address, [reply]);
      }

      const neededIdsFor = (reply: (typeof eligible)[number], chosen: ReadonlySet<string>): string[] => {
        const list = repliesByAddress.get(reply.address) ?? [];
        const needed: string[] = [];
        for (const other of list) {
          if (other.id === reply.id || other.receivedAtMs > reply.receivedAtMs) {
            if (!chosen.has(other.id)) needed.push(other.id);
          }
        }
        return needed;
      };

      const newestItemByAddress: Array<(typeof eligible)[number]> = [];
      const seenAddress = new Set<string>();
      for (const reply of eligible) {
        if (reply.itemIds.length === 0 || seenAddress.has(reply.address)) continue;
        seenAddress.add(reply.address);
        newestItemByAddress.push(reply);
      }

      const chosen = new Set<string>();
      const trySelect = (reply: (typeof eligible)[number]): boolean => {
        const needed = neededIdsFor(reply, chosen);
        if (needed.length === 0) return true;
        if (chosen.size + needed.length > FOLLOWUP_REPLY_MESSAGES_MAX) return false;
        for (const id of needed) chosen.add(id);
        return true;
      };

      // Pass 1a: prioritize addresses whose newest item-carrying reply has no strictly newer replies (cost 1 slot) so lone itemIds: [] replies cannot starve active answers.
      for (const reply of newestItemByAddress) {
        if (chosen.size >= FOLLOWUP_REPLY_MESSAGES_MAX) break;
        if (neededIdsFor(reply, chosen).length === 1) trySelect(reply);
      }
      // Pass 1b: include addresses whose newest item-carrying reply requires a retraction+item bundle when the full bundle fits together.
      for (const reply of newestItemByAddress) {
        if (chosen.size >= FOLLOWUP_REPLY_MESSAGES_MAX) break;
        if (!chosen.has(reply.id)) trySelect(reply);
      }
      // Pass 2: fill remaining slots newest-first with additional item-carrying replies, atomically bundling any unchosen strictly newer replies of the same address.
      for (const reply of eligible) {
        if (chosen.size >= FOLLOWUP_REPLY_MESSAGES_MAX) break;
        if (reply.itemIds.length === 0 || chosen.has(reply.id)) continue;
        trySelect(reply);
      }

      const chosenReplies: FollowupReplyFacts['replies'] = eligible
        .filter((reply) => chosen.has(reply.id))
        .map((reply) => ({
          id: reply.id,
          conversationId: reply.conversationId,
          address: reply.address,
          receivedAt: reply.receivedAt,
          text: reply.text,
          itemIds: reply.itemIds,
          ...(reply.clipped ? { clipped: true as const } : {}),
        }));
      const replies: FollowupReplyFacts['replies'] = chosenReplies;
      const repliesCut = eligible.length - chosenReplies.length;
      const carriedItemSet = new Set<string>();
      for (const reply of chosenReplies) for (const id of reply.itemIds) carriedItemSet.add(id);
      if (carriedItemSet.size === 0) {
        return finish([], [], repliesCut);
      }

      const items = candidates
        .filter((item) => carriedItemSet.has(item.id))
        .map(({ id, title, who, when }) => ({ id, title, who, when }));

      return finish(items, replies, repliesCut);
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
    if (!(await hasInboxEmailAccess(ctx.trx, ctx.orgId))) {
      throw new DomainError('FOLLOWUP_REPLY_NO_INBOX', 403, 'You do not have permission to read customer email threads');
    }
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 422, 'AI reading customer messages is turned off for this organization');
    }
    // Hold the meeting row FOR NO KEY UPDATE and re-verify recorder ownership and text retention so concurrent delete, recorder change, or retention expiry cannot race kernel.member_vy.run.start (#10227).
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!locked || (locked.text_day !== null && dayText(locked.text_day) <= vnDay(new Date()))) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    if (locked.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check follow-up replies for this meeting');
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
