// SPDX-License-Identifier: AGPL-3.0-only
// The stale guards of the hand-save and accept commands of a meeting (#5926): each takes an optional `basedOn`, the stamp the form was shown, and the views carry the stamp to send back.
import { describe, expect, it } from 'vitest';
import { zActionItemAccept, zActionItemEdit, zChapters, zChaptersSave, zMeetingBriefDraftSaveInput, zMeetingResultSave } from '../src/index.ts';

const ID = '0197f2c0-0000-7000-8000-000000000001';
const STAMP = '2026-12-02T10:15:22.123Z';

describe('the stale guards of the meeting drafts', () => {
  it('leave `basedOn` out as before, and take the stamp when a form names it', () => {
    const summary = { meetingId: ID, summary: 'Họp báo giá.', decisions: [] };
    expect(zMeetingResultSave.safeParse(summary).success).toBe(true);
    expect(zMeetingResultSave.safeParse({ ...summary, basedOn: STAMP }).success).toBe(true);
    // null is a form that was given no draft.
    expect(zMeetingResultSave.safeParse({ ...summary, basedOn: null }).success).toBe(true);
    expect(zMeetingResultSave.safeParse({ ...summary, basedOn: 'x'.repeat(41) }).success).toBe(false);
    const brief = { targetKind: 'meeting', targetId: ID, partyId: ID, body: 'Hỏi về báo giá' };
    expect(zMeetingBriefDraftSaveInput.safeParse(brief).success).toBe(true);
    expect(zMeetingBriefDraftSaveInput.safeParse({ ...brief, basedOn: null }).success).toBe(true);
    expect(zMeetingBriefDraftSaveInput.safeParse({ ...brief, basedOn: STAMP }).success).toBe(true);
    const accept = { itemId: ID, confirmed: true, title: 'Gửi báo giá', due: null, positionId: ID };
    expect(zActionItemAccept.safeParse(accept).success).toBe(true);
    expect(zActionItemAccept.safeParse({ ...accept, basedOn: STAMP }).success).toBe(true);
    // An item always has a stamp, so null is not a stamp here.
    expect(zActionItemAccept.safeParse({ ...accept, basedOn: null }).success).toBe(false);
    expect(zChaptersSave.safeParse({ meetingId: ID, chapters: [] }).success).toBe(true);
    expect(zChaptersSave.safeParse({ meetingId: ID, chapters: [], basedOn: '' }).success).toBe(true);
    expect(zChaptersSave.safeParse({ meetingId: ID, chapters: [], basedOn: '2:' + STAMP }).success).toBe(true);
  });

  it('count an edit by what it changes, never by the stamp', () => {
    expect(zActionItemEdit.safeParse({ itemId: ID, title: 'Gửi báo giá, gấp' }).success).toBe(true);
    expect(zActionItemEdit.safeParse({ itemId: ID, title: 'Gửi báo giá, gấp', basedOn: STAMP }).success).toBe(true);
    expect(zActionItemEdit.safeParse({ itemId: ID, basedOn: STAMP }).success).toBe(false);
    expect(zActionItemEdit.safeParse({ itemId: ID }).success).toBe(false);
  });

  it('read a chapters answer from before the version, and one with it', () => {
    expect(zChapters.safeParse({ meetingId: ID, draft: [], published: [] }).success).toBe(true);
    expect(zChapters.safeParse({ meetingId: ID, draft: [], published: [], draftVersion: '' }).success).toBe(true);
    expect(zChapters.safeParse({ meetingId: ID, draft: [], published: [], draftVersion: '1:' + STAMP }).success).toBe(true);
  });
});
