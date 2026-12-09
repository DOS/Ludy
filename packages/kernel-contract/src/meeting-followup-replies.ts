// SPDX-License-Identifier: AGPL-3.0-only
// Which recipients of a meeting's sent follow-up mail answered it (Meetings #6102, proposal 4 of the research on #932, step 1, no AI; step 2 #6299 Vy per-item check).
// In step 1 the recorder sees, per recipient address, whether that recipient has a VERIFIED reply in Hộp thư, the day of the latest one and the Inbox thread to open.
// In step 2 (#6299) the recorder may click once to have their own Vy inspect those VERIFIED replies (with quoted history stripped and org AI auto_draft enabled) and flag
// each published action item as confirmed, disputed, or no_word with the customer's exact quoted sentence. Nothing of the reply text or quote is stored.
import { z } from 'zod';
import { zMeetingLanguage } from './meetings.ts';
import { zId } from './schemas.ts';

// The most addresses listed: a send holds at most FOLLOWUP_RECIPIENTS_MAX of them and a meeting may be sent more than once.
export const FOLLOWUP_REPLIES_MAX = 100;

export const FOLLOWUP_REPLY_ITEMS_MAX = 20;
export const FOLLOWUP_REPLY_MESSAGES_MAX = 10;
export const FOLLOWUP_REPLY_MESSAGE_CHARS_MAX = 1500;
export const FOLLOWUP_REPLY_QUOTE_CHARS_MAX = 240;

const FOLLOWUP_REPLY_STATUSES = ['confirmed', 'disputed', 'no_word'] as const;
const FOLLOWUP_REPLY_CHECK_STATES = ['checked', 'none', 'failed'] as const;
// `forbidden` (no right to work with Vy), `paused` (a kill switch) and `budget` (spent) are the reasons note_status gives too (#7197): the button is not shown just to fail at the click.
const FOLLOWUP_REPLY_STATUS_REASONS = ['off', 'not_recorder', 'auto_draft_off', 'no_inbox_access', 'forbidden', 'paused', 'budget'] as const;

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

export const zFollowupReplyStatus = z.strictObject({
  meetingId: zId,
  enabled: z.boolean(),
  reason: z.enum(FOLLOWUP_REPLY_STATUS_REASONS).nullable(),
});
export type FollowupReplyStatus = z.infer<typeof zFollowupReplyStatus>;

const zFollowupReplyFactsItem = z.strictObject({
  id: zId,
  title: z.string().min(1).max(300),
  who: z.string().max(120),
  when: z.string().max(120),
});

const zFollowupReplyFactsMessage = z.strictObject({
  id: zId,
  conversationId: zId,
  address: z.string().min(3).max(320),
  receivedAt: z.string().min(1),
  text: z.string().min(1).max(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX),
  // The published action item ids carried as they currently stand by the specific sent mail this reply answered (#7508).
  itemIds: z.array(zId).max(FOLLOWUP_REPLY_ITEMS_MAX).optional(),
  // Set (true) when the customer's own words were longer than FOLLOWUP_REPLY_MESSAGE_CHARS_MAX and the text above is the first part of them (#7623): a retraction after the cut is not seen, so no "confirmed" may rest on it.
  clipped: z.literal(true).optional(),
});

export const zFollowupReplyFacts = z.strictObject({
  meetingId: zId,
  language: zMeetingLanguage,
  inboxAccess: z.boolean(),
  items: z.array(zFollowupReplyFactsItem).max(FOLLOWUP_REPLY_ITEMS_MAX),
  replies: z.array(zFollowupReplyFactsMessage).max(FOLLOWUP_REPLY_MESSAGES_MAX),
  // What the caps left out (#7509), present only when more than 0: published items past the first FOLLOWUP_REPLY_ITEMS_MAX, and replies that answered a mail of this meeting past the
  // FOLLOWUP_REPLY_MESSAGES_MAX read (the newest reply of each address is read first). The panel says so, so "No word yet" is not read as covering what was not read.
  itemsCut: z.number().int().min(1).optional(),
  repliesCut: z.number().int().min(1).optional(),
  // Sent mails of the meeting past the newest 500, which are not read, so a reply to one of them is not looked for (#7629).
  mailsCut: z.number().int().min(1).optional(),
});
export type FollowupReplyFacts = z.infer<typeof zFollowupReplyFacts>;

const zFollowupReplyItemResult = z.strictObject({
  itemId: zId,
  title: z.string().min(1).max(300),
  status: z.enum(FOLLOWUP_REPLY_STATUSES),
  quote: z.string().min(1).max(FOLLOWUP_REPLY_QUOTE_CHARS_MAX).nullable(),
  address: z.string().min(3).max(320).nullable(),
  conversationId: zId.nullable(),
  repliedAt: z.string().min(1).nullable(),
});

export const zFollowupReplyCheckAnswer = z.strictObject({
  state: z.enum(FOLLOWUP_REPLY_CHECK_STATES),
  errorCode: z.string().nullable(),
  items: z.array(zFollowupReplyItemResult).max(FOLLOWUP_REPLY_ITEMS_MAX),
  dropped: z.number().int().min(0),
  // The same counts as the facts the check read (#7509), present only when more than 0.
  itemsCut: z.number().int().min(1).optional(),
  repliesCut: z.number().int().min(1).optional(),
  mailsCut: z.number().int().min(1).optional(),
  // How many of the replies read were cut at FOLLOWUP_REPLY_MESSAGE_CHARS_MAX (the `clipped` of the facts, #7623), present only when more than 0: the panel says a retraction after the cut is not seen (#7634).
  repliesClipped: z.number().int().min(1).max(FOLLOWUP_REPLY_MESSAGES_MAX).optional(),
});
export type FollowupReplyCheckAnswer = z.infer<typeof zFollowupReplyCheckAnswer>;
