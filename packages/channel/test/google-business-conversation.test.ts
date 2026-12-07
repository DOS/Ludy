// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Google Business Profile (Google Maps) reviews adapter (#6827, plan docs/plan/conversations-channels.md section 4.7).
// All HTTP calls are mocked via fetchImpl; no live network requests.
import { describe, expect, it } from 'vitest';
import {
  GOOGLE_BUSINESS_REPLY_MAX,
  GOOGLE_BUSINESS_REVIEW_PAGES_MAX,
  GOOGLE_BUSINESS_REVIEW_SCOPE_ID,
  GoogleBusinessPublisher,
  type Fetch,
} from '../src/index.ts';

const APP = {
  clientId: '123456789012-abcdefgh12345678.apps.googleusercontent.com',
  clientSecret: 'test-google-secret-not-real',
};
const LOCATION = 'accounts/1001/locations/2002';
const OTHER_LOCATION = 'accounts/1001/locations/9999';
const SECRET = JSON.stringify({ accessToken: 'ya29.test-token', refreshToken: '1//test-refresh' });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GoogleBusinessConversations.history (#6827)', () => {
  it('polls reviews, formats star rating and comment, emits outbound reply echo, and stops at since cutoff', async () => {
    const calls: string[] = [];
    const fetchImpl: Fetch = async (url) => {
      calls.push(String(url));
      return jsonResponse({
        reviews: [
          {
            name: `${LOCATION}/reviews/rev-1`,
            reviewId: 'rev-1',
            reviewer: { displayName: 'Khách A' },
            starRating: 'FIVE',
            comment: 'Dịch vụ rất tốt!',
            createTime: '2026-12-06T10:00:00.000Z',
            updateTime: '2026-12-06T10:00:00.000Z',
          },
          {
            name: `${LOCATION}/reviews/rev-2`,
            reviewId: 'rev-2',
            reviewer: { displayName: 'Khách B', isAnonymous: true },
            starRating: 'FOUR',
            createTime: '2026-12-06T09:00:00.000Z',
            updateTime: '2026-12-06T09:30:00.000Z',
            reviewReply: {
              comment: 'Cảm ơn quý khách!',
              updateTime: '2026-12-06T09:30:00.000Z',
            },
          },
          {
            name: `${LOCATION}/reviews/rev-old`,
            reviewId: 'rev-old',
            reviewer: { displayName: 'Khách Cũ' },
            starRating: 'THREE',
            comment: 'Cũ rồi',
            createTime: '2026-12-05T00:00:00.000Z',
            updateTime: '2026-12-05T00:00:00.000Z',
          },
        ],
        nextPageToken: 'page-2-should-not-be-fetched',
      });
    };

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;
    const res = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T08:00:00.000Z'),
      maxChats: 50,
      scopes: [GOOGLE_BUSINESS_REVIEW_SCOPE_ID],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`https://mybusiness.googleapis.com/v4/${LOCATION}/reviews?`);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.complete).toBe(true);
    expect(res.units).toBe(1);
    expect(res.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: `${LOCATION}/reviews/rev-1`,
        messageId: 'review:rev-1',
        direction: 'in',
        contact: { id: 'review:rev-1', name: 'Khách A' },
        text: '[5/5 sao] Dịch vụ rất tốt!',
        at: '2026-12-06T10:00:00.000Z',
      },
      {
        kind: 'comment_thread',
        threadId: `${LOCATION}/reviews/rev-2`,
        messageId: 'review:rev-2',
        direction: 'in',
        contact: { id: 'review:rev-2' },
        text: '[4/5 sao]',
        at: '2026-12-06T09:00:00.000Z',
        edited: true,
      },
      {
        kind: 'comment_thread',
        threadId: `${LOCATION}/reviews/rev-2`,
        messageId: 'reply:rev-2',
        direction: 'out',
        contact: { id: 'review:rev-2' },
        text: 'Cảm ơn quý khách!',
        at: '2026-12-06T09:30:00.000Z',
        edited: true,
      },
    ]);
  });

  it('bounds pagination to GOOGLE_BUSINESS_REVIEW_PAGES_MAX per location', async () => {
    let pageCalls = 0;
    const fetchImpl: Fetch = async () => {
      pageCalls += 1;
      return jsonResponse({
        reviews: [
          {
            name: `${LOCATION}/reviews/rev-p${pageCalls}`,
            reviewId: `rev-p${pageCalls}`,
            starRating: 'FIVE',
            comment: `Review page ${pageCalls}`,
            createTime: '2026-12-06T10:00:00.000Z',
            updateTime: '2026-12-06T10:00:00.000Z',
          },
        ],
        nextPageToken: `token-${pageCalls + 1}`,
      });
    };

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;
    const res = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 500,
      scopes: [GOOGLE_BUSINESS_REVIEW_SCOPE_ID],
    });

    expect(pageCalls).toBe(GOOGLE_BUSINESS_REVIEW_PAGES_MAX);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.complete).toBe(false);
    expect(res.events).toHaveLength(GOOGLE_BUSINESS_REVIEW_PAGES_MAX);
    expect(res.units).toBe(GOOGLE_BUSINESS_REVIEW_PAGES_MAX);
  });

  it('ignores reviews belonging to a different location and refuses missing scope or bad location', async () => {
    const fetchImpl: Fetch = async () =>
      jsonResponse({
        reviews: [
          {
            name: `${OTHER_LOCATION}/reviews/rev-foreign`,
            starRating: 'ONE',
            comment: 'Foreign',
            createTime: '2026-12-06T10:00:00.000Z',
          },
        ],
      });

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;
    const badScope = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
      scopes: ['openid'],
    });
    expect(badScope).toMatchObject({ kind: 'failed', retry: false, code: 'MISSING_SCOPE' });

    const badLocation = await adapter.history({
      externalAccountId: 'not-a-location',
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
    });
    expect(badLocation).toMatchObject({ kind: 'failed', retry: false, code: 'BAD_LOCATION' });

    const res = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
      scopes: [GOOGLE_BUSINESS_REVIEW_SCOPE_ID],
    });
    expect(res).toMatchObject({ kind: 'ok', events: [], complete: true });
  });

  it('returns quotaUntil backoff on 429 and preserves partial events if 429 happens on page 2', async () => {
    let page = 0;
    const fetchImpl: Fetch = async () => {
      page += 1;
      if (page === 1) {
        return jsonResponse({
          reviews: [
            {
              name: `${LOCATION}/reviews/rev-1`,
              starRating: 'FIVE',
              comment: 'First page',
              createTime: '2026-12-06T10:00:00.000Z',
            },
          ],
          nextPageToken: 'p2',
        });
      }
      return jsonResponse({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }, 429);
    };

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;
    const partial = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
    });
    expect(partial.kind).toBe('ok');
    if (partial.kind !== 'ok') return;
    expect(partial.complete).toBe(false);
    expect(partial.events).toHaveLength(1);
    expect(partial.quotaUntil).toBeInstanceOf(Date);

    const immediate429 = new GoogleBusinessPublisher(APP, async () =>
      jsonResponse({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }, 429),
    ).conversations;
    const failed = await immediate429.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
    });
    expect(failed.kind).toBe('failed');
    if (failed.kind !== 'failed') return;
    expect(failed.retry).toBe(true);
    expect(failed.quotaUntil).toBeInstanceOf(Date);
  });

  it('bounds astral-emoji display names and comments by UTF-16 length without splitting surrogate pairs, enforces 193-char review id cap, and ignores prototype starRating keys', async () => {
    const okId = 'r'.repeat(193);
    const tooLongId = 'r'.repeat(194);
    const emojiName = '😀'.repeat(150); // 150 code points = 300 UTF-16 code units
    const emojiComment = '🔥'.repeat(10_500); // 10,500 code points = 21,000 UTF-16 code units
    const fetchImpl: Fetch = async () =>
      jsonResponse({
        reviews: [
          {
            name: `${LOCATION}/reviews/${okId}`,
            reviewId: okId,
            reviewer: { displayName: emojiName },
            starRating: 'toString',
            comment: emojiComment,
            createTime: '2026-12-06T10:00:00.000Z',
            updateTime: '2026-12-06T10:00:00.000Z',
          },
          {
            name: `${LOCATION}/reviews/${tooLongId}`,
            reviewId: tooLongId,
            reviewer: { displayName: 'Ignored' },
            starRating: 'FIVE',
            comment: 'Should be skipped',
            createTime: '2026-12-06T10:00:00.000Z',
            updateTime: '2026-12-06T10:00:00.000Z',
          },
        ],
      });

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;
    const res = await adapter.history({
      externalAccountId: LOCATION,
      secret: SECRET,
      since: new Date('2026-12-06T00:00:00.000Z'),
      maxChats: 50,
      scopes: [GOOGLE_BUSINESS_REVIEW_SCOPE_ID],
    });
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.events).toHaveLength(1);
    const ev = res.events[0]!;
    expect(ev.contact.id).toBe(`review:${okId}`);
    expect(ev.contact.id.length).toBe(200);
    expect(ev.contact.name).toBeDefined();
    expect(ev.contact.name!.length).toBeLessThanOrEqual(200);
    expect(ev.contact.name!.isWellFormed()).toBe(true);
    expect(ev.text.length).toBeLessThanOrEqual(20_000);
    expect(ev.text.isWellFormed()).toBe(true);
    expect(ev.text.startsWith('[')).toBe(false);

    // Reply also enforces 193-char max on review id.
    const badReply = await adapter.reply({
      externalAccountId: LOCATION,
      secret: SECRET,
      kind: 'comment_thread',
      threadId: `${LOCATION}/reviews/${tooLongId}`,
      postId: null,
      contactId: `review:${okId}`,
      text: 'Cảm ơn!',
      callKey: 'call-id-cap',
    });
    expect(badReply).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'BAD_REVIEW_ID' });
  });
});

describe('GoogleBusinessConversations.reply (#6827)', () => {
  it('sends PUT /v4/{location}/reviews/{id}/reply and refuses cross-location or oversized replies', async () => {
    const sent: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl: Fetch = async (url, init) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return jsonResponse({ comment: 'Cảm ơn bạn đã đánh giá!', updateTime: '2026-12-06T11:00:00.000Z' });
    };

    const adapter = new GoogleBusinessPublisher(APP, fetchImpl).conversations;

    const ok = await adapter.reply({
      externalAccountId: LOCATION,
      secret: SECRET,
      kind: 'comment_thread',
      threadId: `${LOCATION}/reviews/rev-1`,
      postId: null,
      contactId: 'review:rev-1',
      text: 'Cảm ơn bạn đã đánh giá!',
      callKey: 'call-1',
    });
    expect(ok).toEqual({ kind: 'accepted', externalId: 'reply:rev-1' });
    expect(sent).toEqual([
      {
        method: 'PUT',
        url: `https://mybusiness.googleapis.com/v4/${LOCATION}/reviews/rev-1/reply`,
        body: { comment: 'Cảm ơn bạn đã đánh giá!' },
      },
    ]);

    const crossLoc = await adapter.reply({
      externalAccountId: LOCATION,
      secret: SECRET,
      kind: 'comment_thread',
      threadId: `${OTHER_LOCATION}/reviews/rev-1`,
      postId: null,
      contactId: 'review:rev-1',
      text: 'Nope',
      callKey: 'call-2',
    });
    expect(crossLoc).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'BAD_REVIEW_ID' });

    const tooLong = await adapter.reply({
      externalAccountId: LOCATION,
      secret: SECRET,
      kind: 'comment_thread',
      threadId: `${LOCATION}/reviews/rev-1`,
      postId: null,
      contactId: 'review:rev-1',
      text: 'a'.repeat(GOOGLE_BUSINESS_REPLY_MAX + 1),
      callKey: 'call-3',
    });
    expect(tooLong).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'TEXT_TOO_LONG' });
    expect(sent).toHaveLength(1);
  });

  it('maps 401, 403, 404, 429, and 500 responses cleanly', async () => {
    const replyWith = (status: number, body: unknown) =>
      new GoogleBusinessPublisher(APP, async () => jsonResponse(body, status)).conversations.reply({
        externalAccountId: LOCATION,
        secret: SECRET,
        kind: 'comment_thread',
        threadId: `${LOCATION}/reviews/rev-1`,
        postId: null,
        contactId: 'review:rev-1',
        text: 'Xin cảm ơn!',
        callKey: `call-${status}`,
      });

    expect(await replyWith(401, { error: { status: 'UNAUTHENTICATED' } })).toMatchObject({ kind: 'rejected', error: 'token_expired' });
    expect(await replyWith(403, { error: { status: 'PERMISSION_DENIED' } })).toMatchObject({ kind: 'rejected', error: 'permission' });
    expect(await replyWith(404, { error: { status: 'NOT_FOUND' } })).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'REVIEW_NOT_FOUND' });
    expect(await replyWith(429, { error: { status: 'RESOURCE_EXHAUSTED' } })).toMatchObject({ kind: 'rejected', error: 'rate_limited' });
    expect(await replyWith(500, { error: { status: 'INTERNAL' } })).toMatchObject({ kind: 'unknown' });
  });
});
