// SPDX-License-Identifier: AGPL-3.0-only
// The answer of "which recipients of the follow-up replied" (Meetings #6102): addresses, the day and the thread of a verified reply, a count of the unverified ones, and no text of any reply.
import { describe, expect, it } from 'vitest';
import { FOLLOWUP_REPLIES_MAX, zFollowupReplies } from '../src/index.ts';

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
