// SPDX-License-Identifier: AGPL-3.0-only
// Which recipients of a meeting's sent follow-up mail answered it (Meetings #6102, proposal 4 of the research on #932, step 1, no AI). The recorder sees, per recipient address, whether that recipient has a
// VERIFIED reply in Hộp thư, the day of the latest one and the Inbox thread to open. The shapes hold no text of any reply: the server never reads it for this, and a reply whose sender the receiving server did
// not vouch for is only counted, never listed. A reply is the recipient's own only when it names our mail in its References or In-Reply-To (the Message-ID, or its Amazon SES form) AND comes from the exact
// address the mail went to: the rule of the thread finder (packages/kernel conversations.ts, "only the thread's own customer continues it").
import { z } from 'zod';
import { zId } from './schemas.ts';

// The most addresses listed: a send holds at most FOLLOWUP_RECIPIENTS_MAX of them and a meeting may be sent more than once.
export const FOLLOWUP_REPLIES_MAX = 100;

export const zFollowupReplyRecipient = z.strictObject({
  address: z.string().min(3).max(320),
  // The time of the recipient's latest verified reply, or null when there is none.
  repliedAt: z.string().min(1).nullable(),
  // The Inbox thread of that reply, or null when there is none.
  conversationId: zId.nullable(),
});
export type FollowupReplyRecipient = z.infer<typeof zFollowupReplyRecipient>;

export const zFollowupReplies = z.strictObject({
  meetingId: zId,
  // Every address a follow-up mail of this meeting went to, once each, by address; empty when none was sent.
  recipients: z.array(zFollowupReplyRecipient).max(FOLLOWUP_REPLIES_MAX),
  // Whether the recorder may read email threads in Hộp thư (the Inbox's own row security: owner and admin, or the permission to read direct conversations). When false nothing could be looked up, and the
  // screen says so instead of presenting "no reply" as a fact.
  inboxAccess: z.boolean(),
  // The replies that match a mail of this meeting and its recipient but whose sender was not verified: counted, never listed or linked.
  unverified: z.number().int().min(0),
});
export type FollowupReplies = z.infer<typeof zFollowupReplies>;
