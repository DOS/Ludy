// SPDX-License-Identifier: AGPL-3.0-only
// The answer of "which recipients of the follow-up replied" (Meetings #6102): addresses, the day and the thread of a verified reply, a count of the unverified ones, and no text of any reply.
import { describe, expect, it } from 'vitest';
import { FOLLOWUP_REPLIES_MAX, FOLLOWUP_REPLY_MESSAGES_MAX, zFollowupReplies, zFollowupReplyCheckAnswer, zFollowupReplyFacts } from '../src/index.ts';

const id = '11111111-1111-4111-8111-111111111111';
const replied = { address: 'khach@mau.test', repliedAt: '2026-12-02T08:00:00.000Z', conversationId: id };
const silent = { address: 'nguoi.khac@mau.test', repliedAt: null, conversationId: null };

describe('zFollowupReplies', () => {
  it('holds recipients with or without a verified reply and a count of unverified ones', () => {
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [replied, silent], unverified: 1, inboxAccess: true }).success).toBe(true);
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [], unverified: 0, inboxAccess: true }).success).toBe(true);
  });

  it('says whether the recorder may read the Inbox, and needs it said', () => {
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [silent], unverified: 0, inboxAccess: false }).success).toBe(true);
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [silent], unverified: 0 }).success).toBe(false);
  });

  it('has no place for the text of a reply, a subject or a sender name, and refuses extra keys everywhere', () => {
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [{ ...replied, text: 'Đồng ý' }], unverified: 0, inboxAccess: true }).success).toBe(false);
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [{ ...replied, subject: 'Re: Tóm tắt' }], unverified: 0, inboxAccess: true }).success).toBe(false);
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [], unverified: 0, inboxAccess: true, preview: 'x' }).success).toBe(false);
  });

  it('refuses a malformed thread, a negative count and too many recipients', () => {
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [{ ...replied, conversationId: 'not-a-uuid' }], unverified: 0, inboxAccess: true }).success).toBe(false);
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: [], unverified: -1, inboxAccess: true }).success).toBe(false);
    const many = Array.from({ length: FOLLOWUP_REPLIES_MAX + 1 }, (_, i) => ({ ...silent, address: `a${i}@mau.test` }));
    expect(zFollowupReplies.safeParse({ meetingId: id, recipients: many, unverified: 0, inboxAccess: true }).success).toBe(false);
  });
});

// What the caps left out (#7509): present only when more than 0, in the facts and in the answer built from them.
describe('the counts of what the caps left out', () => {
  const facts = { meetingId: id, language: 'vi', inboxAccess: true, items: [], replies: [] };
  const answer = { state: 'checked', errorCode: null, items: [], dropped: 0 };

  it('are optional, whole and at least 1, in the facts and in the check answer', () => {
    expect(zFollowupReplyFacts.safeParse(facts).success).toBe(true);
    expect(zFollowupReplyFacts.safeParse({ ...facts, itemsCut: 2, repliesCut: 3, mailsCut: 4 }).success).toBe(true);
    expect(zFollowupReplyCheckAnswer.safeParse(answer).success).toBe(true);
    expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, itemsCut: 1, repliesCut: 1, mailsCut: 1 }).success).toBe(true);
    for (const bad of [0, -1, 1.5, '2']) {
      expect(zFollowupReplyFacts.safeParse({ ...facts, itemsCut: bad }).success, `facts itemsCut ${String(bad)}`).toBe(false);
      expect(zFollowupReplyFacts.safeParse({ ...facts, repliesCut: bad }).success, `facts repliesCut ${String(bad)}`).toBe(false);
      expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, itemsCut: bad }).success, `answer itemsCut ${String(bad)}`).toBe(false);
      expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, repliesCut: bad }).success, `answer repliesCut ${String(bad)}`).toBe(false);
      expect(zFollowupReplyFacts.safeParse({ ...facts, mailsCut: bad }).success, `facts mailsCut ${String(bad)}`).toBe(false);
      expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, mailsCut: bad }).success, `answer mailsCut ${String(bad)}`).toBe(false);
    }
  });
});

describe('the count of replies read only in part (#7634)', () => {
  const answer = { state: 'checked', errorCode: null, items: [], dropped: 0 };

  it('is optional, whole, at least 1 and at most the replies a check reads, in the check answer only', () => {
    expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, repliesClipped: 1 }).success).toBe(true);
    expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, repliesClipped: FOLLOWUP_REPLY_MESSAGES_MAX }).success).toBe(true);
    for (const bad of [0, -1, 1.5, '2', FOLLOWUP_REPLY_MESSAGES_MAX + 1]) {
      expect(zFollowupReplyCheckAnswer.safeParse({ ...answer, repliesClipped: bad }).success, `answer repliesClipped ${String(bad)}`).toBe(false);
    }
    // The facts carry the mark per reply (`clipped`), not a count.
    expect(zFollowupReplyFacts.safeParse({ meetingId: id, language: 'vi', inboxAccess: true, items: [], replies: [], repliesClipped: 1 }).success).toBe(false);
  });
});
