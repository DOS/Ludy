// SPDX-License-Identifier: AGPL-3.0-only
// YouTube comments in the conversation core (#3134) against recorded answers. The answer shapes are the plan's [M] ones (no official page was read: the
// build session's network denied developers.google.com); the live check (docs/runbooks/youtube-conversations-live-check.md) settles them. No live call.
import { describe, expect, it } from 'vitest';
import { YOUTUBE_POLL_PAGES_MAX, YOUTUBE_REPLY_REFRESH_MAX, YouTubePublisher, type Fetch } from '../src/index.ts';

const APP = { clientId: '123456789012-abcdefgh12345678.apps.googleusercontent.com', clientSecret: 'test-google-secret-not-real' };
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const OTHER = 'UCzyxwvutsrqponmlkjihgfe';
const VIDEO = 'dQw4w9WgXcQ';
const SECRET = JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' });
const SINCE = new Date('2026-11-01T00:00:00Z');
const THREAD = 'UgxAAAAAAAAAAAAAAAAAAAAAAAAB';

type Answer = { status?: number; body?: unknown; network?: true };
function google(routes: Record<string, Answer[]>) {
  const calls: { route: string; url: URL; body: unknown; auth: string | null }[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const route = `${init?.method ?? 'GET'} ${url.pathname}`;
    const raw = init?.body;
    calls.push({ route, url, body: typeof raw === 'string' ? JSON.parse(raw) : undefined, auth: new Headers(init?.headers).get('authorization') });
    const answer = routes[route]?.shift() ?? { status: 500, body: { error: { message: `no answer for ${route}`, errors: [{ reason: 'backendError' }] } } };
    if (answer.network) throw new TypeError('fetch failed');
    // A 204 has no body (a Response refuses one), as Google answers a moderation call.
    if (answer.status === 204) return new Response(null, { status: 204 });
    if (answer.body === null) return new Response('<html>', { status: answer.status ?? 200 });
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}
const refusal = (status: number, reason: string): Answer => ({ status, body: { error: { code: status, message: 'refused', errors: [{ reason }] } } });
const comment = (id: string, over: { author?: string; name?: string; text?: string; at?: string; parentId?: string; moderationStatus?: string } = {}) => ({
  id,
  snippet: {
    authorDisplayName: over.name ?? '@khach-hang',
    authorChannelId: { value: over.author ?? OTHER },
    textDisplay: over.text ?? 'Video này dùng loại bột nào vậy shop?',
    publishedAt: over.at ?? '2026-11-13T09:00:00Z',
    ...(over.parentId ? { parentId: over.parentId } : {}),
    ...(over.moderationStatus !== undefined ? { moderationStatus: over.moderationStatus } : {}),
  },
});
const thread = (id: string, top: ReturnType<typeof comment>, replies: ReturnType<typeof comment>[] = [], total = replies.length) => ({
  id,
  snippet: { videoId: VIDEO, channelId: CHANNEL, topLevelComment: top, totalReplyCount: total },
  ...(replies.length > 0 ? { replies: { comments: replies } } : {}),
});
const LIST = 'GET /youtube/v3/commentThreads';
const adapter = (fetchImpl: Fetch) => new YouTubePublisher(APP, fetchImpl).conversations;
const read = (a: ReturnType<typeof adapter>, since = SINCE) => a.history({ externalAccountId: CHANNEL, secret: SECRET, since, maxChats: 25 });

describe('YouTubeConversations.history (#3134)', () => {
  it('reads the channel-wide list in one request and turns a thread into a comment thread under its video, the own reply as out', async () => {
    const { fetchImpl, calls } = google({
      [LIST]: [
        {
          body: {
            items: [
              thread(THREAD, comment(THREAD), [comment(`${THREAD}.9aBcDeFgHiJ`, { author: CHANNEL, name: 'Tiệm Bánh B', text: 'Dạ bột mì số 11 ạ', at: '2026-11-13T09:30:00Z', parentId: THREAD })]),
              thread('UgxBBBBBBBBBBBBBBBBBBBBBBBBB', comment('UgxBBBBBBBBBBBBBBBBBBBBBBBBB', { text: '', at: '2026-11-12T08:00:00Z' })),
            ],
          },
        },
      ],
    });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    // One request, one unit; the whole channel at once, newest first, plain text, with the replies.
    expect(answer.units).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.auth).toBe('Bearer ya29.token-1');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ part: 'snippet,replies', allThreadsRelatedToChannelId: CHANNEL, order: 'time', maxResults: '100', textFormat: 'plainText' });
    // The list ended without a next page, so nothing is missing.
    expect(answer.complete).toBe(true);
    expect(answer.oldest).toBe('2026-11-12T08:00:00.000Z');
    // Oldest first, a thread's top-level comment before its replies.
    expect(answer.events.map((e) => [e.messageId, e.direction, e.threadId, e.postId])).toEqual([
      ['UgxBBBBBBBBBBBBBBBBBBBBBBBBB', 'in', 'UgxBBBBBBBBBBBBBBBBBBBBBBBBB', VIDEO],
      [THREAD, 'in', THREAD, VIDEO],
      [`${THREAD}.9aBcDeFgHiJ`, 'out', THREAD, VIDEO],
    ]);
    expect(answer.events[1]).toMatchObject({ kind: 'comment_thread', text: 'Video này dùng loại bột nào vậy shop?', contact: { id: OTHER, name: '@khach-hang' }, at: '2026-11-13T09:00:00.000Z' });
    // The business's own reply is not a customer: its contact is a placeholder of the thread, with no name.
    expect(answer.events[2]?.contact).toEqual({ id: `commenter:${THREAD}` });
    // A comment with no text still opens a thread, with a placeholder line.
    expect(answer.events[0]?.text).toBe('[Khách gửi bình luận không có chữ]');
  });

  it('stops at the first thread older than `since`, which is the end of what was asked for', async () => {
    const { fetchImpl, calls } = google({
      [LIST]: [
        {
          body: {
            items: [thread(THREAD, comment(THREAD, { at: '2026-11-13T09:00:00Z' })), thread('UgxOLDOLDOLDOLDOLDOLDOLDOLD', comment('UgxOLDOLDOLDOLDOLDOLDOLDOLD', { at: '2026-10-01T09:00:00Z' }))],
            nextPageToken: 'PAGE2',
          },
        },
      ],
    });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind === 'ok' && answer.events.map((e) => e.messageId)).toEqual([THREAD]);
    expect(answer.kind === 'ok' && answer.complete).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('follows the next page and, at its page cap, says the read is not complete and what it cost', async () => {
    const page = (n: number) => ({ body: { items: [thread(`Ugx${String(n).repeat(25)}`, comment(`Ugx${String(n).repeat(25)}`))], nextPageToken: `P${n + 1}` } });
    const { fetchImpl, calls } = google({ [LIST]: [page(1), page(2), page(3), page(4)] });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(calls).toHaveLength(YOUTUBE_POLL_PAGES_MAX);
    expect(answer.units).toBe(YOUTUBE_POLL_PAGES_MAX);
    expect(answer.complete).toBe(false);
    expect(calls[1]?.url.searchParams.get('pageToken')).toBe('P2');
  });

  it('reads the replies of a thread that has more than the list holds, within a cap, and deduplicates', async () => {
    const full = Array.from({ length: YOUTUBE_REPLY_REFRESH_MAX + 2 }, (_, i) => thread(`Ugx${String(i).padStart(2, '0')}${'X'.repeat(23)}`, comment(`Ugx${String(i).padStart(2, '0')}${'X'.repeat(23)}`, { at: `2026-11-13T0${i % 9}:00:00Z` }), [], 8));
    const refreshed = (id: string) => ({ body: { items: [comment(`${id}.AAAAAAAAAAA`, { parentId: id, at: '2026-11-13T10:00:00Z' }), comment(`${id}.BBBBBBBBBBB`, { parentId: id, at: '2026-11-13T10:05:00Z' })] } });
    const { fetchImpl, calls } = google({
      [LIST]: [{ body: { items: full } }],
      'GET /youtube/v3/comments': full.slice(0, YOUTUBE_REPLY_REFRESH_MAX).map((t) => refreshed(t.id)),
    });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    // One list request and at most the refresh cap of reply reads: each is a unit.
    expect(calls.filter((c) => c.route === 'GET /youtube/v3/comments')).toHaveLength(YOUTUBE_REPLY_REFRESH_MAX);
    expect(answer.units).toBe(1 + YOUTUBE_REPLY_REFRESH_MAX);
    expect(calls.find((c) => c.route === 'GET /youtube/v3/comments')?.url.searchParams.get('parentId')).toBe(full[0]?.id);
    // Two threads were left without their replies read: the read says so.
    expect(answer.complete).toBe(false);
    expect(answer.events.filter((e) => e.threadId !== e.messageId && !e.messageId.includes('.'))).toEqual([]);
    expect(new Set(answer.events.map((e) => e.messageId)).size).toBe(answer.events.length);
  });

  it('treats a body that is not JSON as a failed read, never as an empty page, and says when a thread has more replies than one page', async () => {
    // A 200 whose body is not JSON reads as null in the client.
    const raw: Fetch = async () => new Response('<html>', { status: 200 });
    expect(await read(adapter(raw))).toMatchObject({ kind: 'failed', retry: true, code: 'YOUTUBE_BAD_RESPONSE', units: 1 });
    const first = thread(THREAD, comment(THREAD), [], 150);
    const { fetchImpl } = google({ [LIST]: [{ body: { items: [first] } }], 'GET /youtube/v3/comments': [{ body: { items: [comment(`${THREAD}.AAAAAAAAAAA`, { parentId: THREAD })], nextPageToken: 'MORE' } }] });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind === 'ok' && answer.complete).toBe(false);
    expect(answer.kind === 'ok' && answer.events.map((e) => e.messageId)).toContain(`${THREAD}.AAAAAAAAAAA`);
  });

  it('maps a spent project quota to a held poll until the reset, and counts the refused request as a unit', async () => {
    const fixedNow = () => new Date('2026-11-13T12:00:00Z');
    const { fetchImpl } = google({ [LIST]: [refusal(403, 'quotaExceeded')] });
    const answer = await read(new YouTubePublisher(APP, fetchImpl, fixedNow).conversations);
    expect(answer).toMatchObject({ kind: 'failed', retry: false, code: 'YOUTUBE_QUOTA', units: 1 });
    expect(answer.kind === 'failed' && answer.quotaUntil?.toISOString()).toBe('2026-11-14T08:01:00.000Z');
  });

  it('tells a failure worth trying again from one only a person can fix, and never reads without a token', async () => {
    const cases: [Answer, boolean, string][] = [
      [{ network: true }, true, 'NETWORK'],
      [refusal(503, 'backendError'), true, 'backendError'],
      [refusal(429, 'rateLimitExceeded'), true, 'YOUTUBE_RATE_LIMIT'],
      [refusal(401, 'authError'), false, 'YOUTUBE_TOKEN'],
      [refusal(403, 'insufficientPermissions'), false, 'YOUTUBE_RECONNECT'],
      [refusal(403, 'forbidden'), false, 'YOUTUBE_FORBIDDEN'],
    ];
    for (const [answer, retry, code] of cases) {
      const { fetchImpl } = google({ [LIST]: [answer] });
      expect(await read(adapter(fetchImpl))).toMatchObject({ kind: 'failed', retry, code });
    }
    const none = google({});
    expect(await adapter(none.fetchImpl).history({ externalAccountId: CHANNEL, secret: '{}', since: SINCE, maxChats: 25 })).toMatchObject({ kind: 'failed', retry: false, code: 'NO_TOKEN' });
    expect(await adapter(none.fetchImpl).history({ externalAccountId: 'nope', secret: SECRET, since: SINCE, maxChats: 25 })).toMatchObject({ kind: 'failed', retry: false, code: 'BAD_ACCOUNT_ID' });
    expect(none.calls).toHaveLength(0);
  });

  it('forwards confirmed snippet.moderationStatus as hidden and leaves absent statuses undefined (#2331)', async () => {
    const tPublished = 'UgxPUBBBBBBBBBBBBBBBBBBBBBBB';
    const tHeld = 'UgxHELDDDDDDDDDDDDDDDDDDDDDD';
    const tRejected = 'UgxREJJJJJJJJJJJJJJJJJJJJJJJ';
    const tOmitted = 'UgxOMITTTTTTTTTTTTTTTTTTTTTT';
    const { fetchImpl } = google({
      [LIST]: [
        {
          body: {
            items: [
              thread(tPublished, comment(tPublished, { moderationStatus: 'published', at: '2026-11-13T09:01:00Z' })),
              thread(tHeld, comment(tHeld, { moderationStatus: 'heldForReview', at: '2026-11-13T09:02:00Z' })),
              thread(tRejected, comment(tRejected, { moderationStatus: 'rejected', at: '2026-11-13T09:03:00Z' })),
              thread(tOmitted, comment(tOmitted, { at: '2026-11-13T09:04:00Z' })),
            ],
          },
        },
      ],
    });
    const answer = await read(adapter(fetchImpl));
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    const byId = new Map(answer.events.map((e) => [e.messageId, e.hidden]));
    expect(byId.get(tPublished)).toBe(false);
    expect(byId.get(tHeld)).toBe(true);
    expect(byId.get(tRejected)).toBe(true);
    expect(byId.get(tOmitted)).toBeUndefined();
  });

  it('checks heldForReview threads, targeted videoId top-level comments, and latest reply moderationStatus within poll budget without false gaps (#2331)', async () => {
    const tHeld = 'UgxHELDDDDDDDDDDDDDDDDDDDDDD';
    const tHeldParent = 'UgxHPARENTTTTTTTTTTTTTTTTTTT';
    const tHeldReply = `${tHeldParent}.99999999999`;
    const tOldTop = 'UgxOLDTOPPPPPPPPPPPPPPPPPPPP';
    const tMissing = 'UgxMISSSSSSSSSSSSSSSSSSSSSSS';
    const tReply = `${THREAD}.9aBcDeFgHiJ`;
    const tUncertainReplyThread = 'UgxUREPLYYYYYYYYYYYYYYYYYYYY';
    const tUncertainReply = `${tUncertainReplyThread}.1234567890A`;
    const { fetchImpl, calls } = google({
      [LIST]: [
        {
          body: {
            items: [
              thread(
                THREAD,
                comment(THREAD, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }),
                [comment(tReply, { moderationStatus: 'published', parentId: THREAD, at: '2026-11-13T09:06:00Z' })],
                5,
              ),
            ],
          },
        },
        // Second call: moderationStatus=heldForReview returns tHeld (with explicit heldForReview) and tHeldParent
        // (omitted moderationStatus on parent, included only because tHeldReply is heldForReview).
        {
          body: {
            items: [
              thread(tHeld, comment(tHeld, { moderationStatus: 'heldForReview', at: '2026-11-13T09:02:00Z' })),
              thread(tHeldParent, comment(tHeldParent, { at: '2026-11-13T09:01:00Z' }), [
                comment(tHeldReply, { moderationStatus: 'heldForReview', parentId: tHeldParent, at: '2026-11-13T09:01:30Z' }),
              ]),
            ],
          },
        },
        // Third call: targeted videoId published lookup resolves older top-level tOldTop.
        {
          body: {
            items: [thread(tOldTop, comment(tOldTop, { moderationStatus: 'published', at: '2026-10-01T09:00:00Z' }))],
          },
        },
      ],
      'GET /youtube/v3/comments': [
        // Refresh of THREAD confirms tReply transitioned to heldForReview (newer read wins over initial published).
        { body: { items: [comment(tReply, { moderationStatus: 'heldForReview', parentId: THREAD, at: '2026-11-13T09:06:00Z' })] } },
        // Extra uncertain-only reply thread deleted (404) must NOT mark main channel history incomplete.
        refusal(404, 'commentNotFound'),
      ],
    });
    const answer = await adapter(fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tHeld, threadId: tHeld, postId: VIDEO },
        { messageId: tHeldReply, threadId: tHeldParent, postId: VIDEO },
        { messageId: tOldTop, threadId: tOldTop, postId: VIDEO },
        { messageId: tMissing, threadId: tMissing, postId: VIDEO },
        { messageId: tUncertainReply, threadId: tUncertainReplyThread, postId: VIDEO },
      ],
    });
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(answer.complete).toBe(true);
    expect(answer.units).toBe(5);
    const heldCall = calls.find((c) => c.route === LIST && c.url.searchParams.get('moderationStatus') === 'heldForReview');
    expect(heldCall).toBeDefined();
    const vidCall = calls.find((c) => c.route === LIST && c.url.searchParams.get('videoId') === VIDEO);
    expect(vidCall?.url.searchParams.get('moderationStatus')).toBe('published');
    expect(answer.events.find((e) => e.messageId === tHeld)).toMatchObject({ messageId: tHeld, hidden: true, hiddenOnly: true });
    expect(answer.events.find((e) => e.messageId === tHeldParent)).toBeUndefined();
    expect(answer.events.find((e) => e.messageId === tHeldReply)).toMatchObject({ messageId: tHeldReply, hidden: true, hiddenOnly: true });
    expect(answer.events.find((e) => e.messageId === tOldTop)).toMatchObject({ messageId: tOldTop, hidden: false, hiddenOnly: true });
    expect(answer.events.find((e) => e.messageId === tReply)).toMatchObject({ messageId: tReply, hidden: true });
    expect(answer.events.find((e) => e.messageId === tMissing)).toBeUndefined();
  });

  it('uses remaining poll units to keep full 5 incomplete reply refreshes on 1-page polls even with uncertain comments (#2331)', async () => {
    const tHeldOnly = 'UgxHELDONLYYYYYYYYYYYYYYYYYY';
    const fiveThreads = Array.from({ length: YOUTUBE_REPLY_REFRESH_MAX }, (_, i) =>
      thread(`UgxINC${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, comment(`UgxINC${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, { moderationStatus: 'published' }), [], 5),
    );
    const { fetchImpl } = google({
      [LIST]: [
        { body: { items: fiveThreads } },
        { body: { items: [] } },
      ],
      'GET /youtube/v3/comments': fiveThreads.map((t) => ({
        body: { items: [comment(`${t.id}.AAAAAAAAAAA`, { parentId: t.id, at: '2026-11-13T10:00:00Z' })] },
      })),
    });
    const answer = await adapter(fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tHeldOnly, threadId: tHeldOnly, postId: null }],
    });
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(answer.complete).toBe(true);
    expect(answer.units).toBe(1 + YOUTUBE_REPLY_REFRESH_MAX + 1);
  });

  it('does not reserve heldForReview unit or run heldForReview when main poll pages already confirm all uncertain comments (#2331)', async () => {
    const fiveThreads = Array.from({ length: YOUTUBE_REPLY_REFRESH_MAX }, (_, i) =>
      thread(`UgxCNF${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, comment(`UgxCNF${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }), [], 5),
    );
    const { fetchImpl, calls } = google({
      [LIST]: [
        { body: { items: fiveThreads, nextPageToken: 'P2' } },
        { body: { items: [], nextPageToken: 'P3' } },
        { body: { items: [] } },
      ],
      'GET /youtube/v3/comments': fiveThreads.map((t) => ({
        body: { items: [comment(`${t.id}.AAAAAAAAAAA`, { parentId: t.id, at: '2026-11-13T10:00:00Z' })] },
      })),
    });
    const answer = await adapter(fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: fiveThreads[0]!.id, threadId: fiveThreads[0]!.id, postId: VIDEO }],
    });
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(answer.complete).toBe(true);
    expect(answer.units).toBe(YOUTUBE_POLL_PAGES_MAX + YOUTUBE_REPLY_REFRESH_MAX);
    expect(calls.some((c) => c.url.searchParams.get('moderationStatus') === 'heldForReview')).toBe(false);
    expect(answer.uncertainCheckedUntil).toBe(fiveThreads[0]!.id);
  });

  it('keeps complete: true when heldForReview check errors with non-quota failure (#2331)', async () => {
    const tHeldOnly = 'UgxHELDONLYYYYYYYYYYYYYYYYYY';
    const { fetchImpl } = google({
      [LIST]: [
        { body: { items: [thread(THREAD, comment(THREAD, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }))] } },
        refusal(503, 'backendError'),
      ],
    });
    const answer = await adapter(fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tHeldOnly, threadId: tHeldOnly, postId: null }],
    });
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(answer.complete).toBe(true);
    expect(answer.units).toBe(2);
  });

  it('preserves already-fetched events, counts units, and forwards quotaUntil when heldForReview or targeted lookup hits quota (#2331)', async () => {
    const fixedNow = () => new Date('2026-11-13T12:00:00Z');
    const tNew = 'UgxNEWWWWWWWWWWWWWWWWWWWWWWW';
    const tUncertain = 'UgxUNCCCCCCCCCCCCCCCCCCCCCCC';
    const { fetchImpl } = google({
      [LIST]: [
        { body: { items: [thread(tNew, comment(tNew, { moderationStatus: 'published', at: '2026-11-13T09:10:00Z' }))] } },
        refusal(403, 'quotaExceeded'),
      ],
    });
    const answer = await new YouTubePublisher(APP, fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tUncertain, threadId: tUncertain, postId: VIDEO }],
    });
    expect(answer.kind).toBe('ok');
    if (answer.kind !== 'ok') return;
    expect(answer.complete).toBe(true);
    expect(answer.units).toBe(2);
    expect(answer.quotaUntil?.toISOString()).toBe('2026-11-14T08:01:00.000Z');
    expect(answer.events.map((e) => e.messageId)).toContain(tNew);

    // Also preserves events + cursor progress when targeted videoId lookup hits quota after heldForReview succeeded.
    const tOldHeld = 'UgxOLDHELDDDDDDDDDDDDDDDDDDD';
    const g2 = google({
      [LIST]: [
        { body: { items: [thread(tNew, comment(tNew, { moderationStatus: 'published', at: '2026-11-13T09:10:00Z' }))] } },
        { body: { items: [thread(tOldHeld, comment(tOldHeld, { moderationStatus: 'heldForReview', at: '2026-10-10T09:00:00Z' }))] } },
        refusal(403, 'quotaExceeded'),
      ],
    });
    const ans2 = await new YouTubePublisher(APP, g2.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tOldHeld, threadId: tOldHeld, postId: VIDEO },
        { messageId: tUncertain, threadId: tUncertain, postId: VIDEO },
      ],
    });
    expect(ans2.kind).toBe('ok');
    if (ans2.kind !== 'ok') return;
    expect(ans2.units).toBe(3);
    expect(ans2.quotaUntil?.toISOString()).toBe('2026-11-14T08:01:00.000Z');
    expect(ans2.events.map((e) => e.messageId)).toEqual(expect.arrayContaining([tOldHeld, tNew]));
    expect(ans2.uncertainCheckedUntil).toBe(tOldHeld);
  });

  it('continues paginated videoId, parentId, and heldForReview lookups within remaining poll budget and across polls (#2331)', async () => {
    const tDeepTop = 'UgxDEEPTOPPPPPPPPPPPPPPPPPPP';
    const tDeepReplyThread = 'UgxDEEPREPLYYYYYYYYYYYYYYYYY';
    const tDeepReply = `${tDeepReplyThread}.11111111111`;
    const tOtherTop = 'UgxOTHERTOPPPPPPPPPPPPPPPPPP';
    const videoB = 'abcdefghijk';
    // Poll 1: 3 main pages + 1 heldForReview + 1 videoA page1 + 1 replyThread page1 + 1 videoB page1 + 1 videoA page2 = 8 units.
    // videoA page2 still needs page3, so Poll 1 returns videoA: 'VA_P3', and Poll 2 resumes directly from 'VA_P3'.
    const g1 = google({
      [LIST]: [
        { body: { items: [], nextPageToken: 'M2' } },
        { body: { items: [], nextPageToken: 'M3' } },
        { body: { items: [] } },
        { body: { items: [], nextPageToken: 'HELD_P2' } },
        { body: { items: [thread(tOtherTop, comment(tOtherTop, { moderationStatus: 'published', at: '2026-10-01T00:00:00Z' }))], nextPageToken: 'VA_P2' } },
        { body: { items: [] } },
        { body: { items: [], nextPageToken: 'VA_P3' } },
      ],
      'GET /youtube/v3/comments': [
        { body: { items: [], nextPageToken: 'R_P2' } },
      ],
    });
    const p1 = await adapter(g1.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tDeepTop, threadId: tDeepTop, postId: VIDEO },
        { messageId: tDeepReply, threadId: tDeepReplyThread, postId: videoB },
        { messageId: 'UgxMISSINGBBBBBBBBBBBBBBBBBB', threadId: 'UgxMISSINGBBBBBBBBBBBBBBBBBB', postId: videoB },
      ],
    });
    expect(p1.kind).toBe('ok');
    if (p1.kind !== 'ok') return;
    expect(p1.units).toBe(YOUTUBE_POLL_PAGES_MAX + YOUTUBE_REPLY_REFRESH_MAX);
    expect(p1.uncertainPages?.heldPageToken).toBe('HELD_P2');
    expect(p1.uncertainPages?.targets?.[`video:${VIDEO}`]).toBe('VA_P3');
    expect(p1.uncertainPages?.targets?.[`thread:${tDeepReplyThread}`]).toBe('R_P2');
    expect(p1.uncertainPages?.targets?.[`video:${videoB}`]).toBeUndefined();

    // Poll 2 resumes heldForReview at HELD_P2, thread at R_P2, and videoA at VA_P3, confirming tDeepTop and tDeepReply and clearing tokens.
    const g2 = google({
      [LIST]: [
        { body: { items: [] } },
        { body: { items: [] } },
        { body: { items: [thread(tDeepTop, comment(tDeepTop, { moderationStatus: 'published', at: '2026-09-01T00:00:00Z' }))] } },
      ],
      'GET /youtube/v3/comments': [
        { body: { items: [comment(tDeepReply, { moderationStatus: 'heldForReview', parentId: tDeepReplyThread, at: '2026-09-02T00:00:00Z' })] } },
      ],
    });
    const p2 = await adapter(g2.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tDeepTop, threadId: tDeepTop, postId: VIDEO },
        { messageId: tDeepReply, threadId: tDeepReplyThread, postId: videoB },
      ],
      uncertainPages: p1.uncertainPages,
    });
    expect(p2.kind).toBe('ok');
    if (p2.kind !== 'ok') return;
    const heldCall2 = g2.calls.find((c) => c.route === LIST && c.url.searchParams.get('moderationStatus') === 'heldForReview');
    expect(heldCall2?.url.searchParams.get('pageToken')).toBe('HELD_P2');
    const vidCall2 = g2.calls.find((c) => c.route === LIST && c.url.searchParams.get('videoId') === VIDEO);
    expect(vidCall2?.url.searchParams.get('pageToken')).toBe('VA_P3');
    const replyCall2 = g2.calls.find((c) => c.route === 'GET /youtube/v3/comments');
    expect(replyCall2?.url.searchParams.get('pageToken')).toBe('R_P2');
    expect(p2.events.find((e) => e.messageId === tDeepTop)).toMatchObject({ hidden: false, hiddenOnly: true });
    expect(p2.events.find((e) => e.messageId === tDeepReply)).toMatchObject({ hidden: true, hiddenOnly: true });
    expect(p2.uncertainPages).toEqual({});
  });

  it('filters heldForReview to uncertainIds only and alternates last-unit budget with targeted video lookups (#2331)', async () => {
    const tHeldWanted = 'UgxHELDWANTEDDDDDDDDDDDDDDDD';
    const tHeldUnrelated = 'UgxHELDUNRELATEDDDDDDDDDDDDD';
    const tPublishedOld = 'UgxPUBLISHEDOLDDDDDDDDDDDDDD';
    const fourThreads = Array.from({ length: 4 }, (_, i) =>
      thread(`UgxBSY${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, comment(`UgxBSY${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }), [], 5),
    );
    // Poll 1: 3 main pages + 4 refreshes = 7 units, leaving 1 unit. Runs heldForReview (filters out tHeldUnrelated), sets preferTargets: true.
    const g1 = google({
      [LIST]: [
        { body: { items: fourThreads, nextPageToken: 'M2' } },
        { body: { items: [], nextPageToken: 'M3' } },
        { body: { items: [] } },
        {
          body: {
            items: [
              thread(tHeldWanted, comment(tHeldWanted, { moderationStatus: 'heldForReview', at: '2026-10-01T00:00:00Z' })),
              thread(tHeldUnrelated, comment(tHeldUnrelated, { moderationStatus: 'heldForReview', at: '2026-10-01T00:00:00Z' })),
            ],
          },
        },
      ],
      'GET /youtube/v3/comments': fourThreads.map((t) => ({
        body: { items: [comment(`${t.id}.AAAAAAAAAAA`, { parentId: t.id, at: '2026-11-13T10:00:00Z' })] },
      })),
    });
    const p1 = await adapter(g1.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tPublishedOld, threadId: tPublishedOld, postId: VIDEO },
        { messageId: tHeldWanted, threadId: tHeldWanted, postId: VIDEO },
      ],
    });
    expect(p1.kind).toBe('ok');
    if (p1.kind !== 'ok') return;
    expect(p1.events.map((e) => e.messageId)).toContain(tHeldWanted);
    expect(p1.events.map((e) => e.messageId)).not.toContain(tHeldUnrelated);
    expect(p1.uncertainPages?.preferTargets).toBe(true);

    // Poll 2 (still 1 unit remaining after 3 main + 4 refreshes): preferTargets=true skips heldForReview and runs videoId lookup!
    const g2 = google({
      [LIST]: [
        { body: { items: fourThreads, nextPageToken: 'M2' } },
        { body: { items: [], nextPageToken: 'M3' } },
        { body: { items: [] } },
        { body: { items: [thread(tPublishedOld, comment(tPublishedOld, { moderationStatus: 'published', at: '2026-09-01T00:00:00Z' }))] } },
      ],
      'GET /youtube/v3/comments': fourThreads.map((t) => ({
        body: { items: [comment(`${t.id}.AAAAAAAAAAA`, { parentId: t.id, at: '2026-11-13T10:00:00Z' })] },
      })),
    });
    const p2 = await adapter(g2.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tPublishedOld, threadId: tPublishedOld, postId: VIDEO }],
      uncertainPages: p1.uncertainPages,
    });
    expect(p2.kind).toBe('ok');
    if (p2.kind !== 'ok') return;
    expect(g2.calls.some((c) => c.url.searchParams.get('moderationStatus') === 'heldForReview')).toBe(false);
    expect(p2.events.find((e) => e.messageId === tPublishedOld)).toMatchObject({ hidden: false, hiddenOnly: true });
    expect(p2.uncertainPages?.preferTargets).toBeUndefined();
  });

  it('preserves existing 50 multi-page uncertain target tokens instead of evicting them when a 51st target also paginates (#2331)', async () => {
    const existingTargets = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`video:vid${String(i).padStart(2, '0')}xxxxxx`.slice(0, 17), `TOK_${i}`]),
    );
    const t51 = 'UgxFIFTYONEEEEEEEEEEEEEEEEEE';
    const v51 = 'vid51xxxxxx';
    const firstKey = Object.keys(existingTargets)[0]!;
    const { fetchImpl } = google({
      [LIST]: [
        { body: { items: [] } },
        { body: { items: [] } },
        { body: { items: [], nextPageToken: 'NEW_V51_PAGE2' } },
      ],
    });
    const res = await adapter(fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: t51, threadId: t51, postId: v51 }],
      uncertainPages: { targets: existingTargets },
    });
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.uncertainPages?.targets?.[firstKey]).toBe('TOK_0');
    expect(res.uncertainPages?.targets?.[`video:${v51}`]).toBeUndefined();
    expect(Object.keys(res.uncertainPages?.targets ?? {})).toHaveLength(50);
  });

  it('defers reply refreshes displaced by heldForReview reservation and reads them on the next poll (#2331)', async () => {
    const fixedNow = () => new Date('2026-11-14T00:00:00Z');
    const poll1Since = new Date('2026-11-12T00:00:00Z');
    const fiveThreads = Array.from({ length: 5 }, (_, i) =>
      thread(`UgxDEF${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, comment(`UgxDEF${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }), [], 5),
    );
    const tHeldOnly = 'UgxHELDONLYYYYYYYYYYYYYYYYYY';
    // Poll 1: 3 main pages + unconfirmed uncertain comment -> refreshCap = 4, leaving fiveThreads[4] deferred.
    const g1 = google({
      [LIST]: [
        { body: { items: fiveThreads, nextPageToken: 'M2' } },
        { body: { items: [], nextPageToken: 'M3' } },
        { body: { items: [] } },
        { body: { items: [] } },
      ],
      'GET /youtube/v3/comments': fiveThreads.slice(0, 4).map((t) => ({
        body: { items: [comment(`${t.id}.AAAAAAAAAAA`, { parentId: t.id, at: '2026-11-13T10:00:00Z' })] },
      })),
    });
    const p1 = await new YouTubePublisher(APP, g1.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: poll1Since,
      maxChats: 25,
      uncertainComments: [{ messageId: tHeldOnly, threadId: tHeldOnly, postId: null }],
    });
    expect(p1.kind).toBe('ok');
    if (p1.kind !== 'ok') return;
    expect(p1.uncertainPages?.deferredThreads).toEqual([
      { id: fiveThreads[4]!.id, videoId: VIDEO, since: poll1Since.toISOString() },
    ]);

    // Poll 2 starts with a later `since` and empty main channel pages; still refreshes fiveThreads[4] back to Poll 1's `since` and clears deferredThreads.
    const deferredReplyId = `${fiveThreads[4]!.id}.LATEEEEEEEEE`;
    const g2 = google({
      [LIST]: [{ body: { items: [] } }],
      'GET /youtube/v3/comments': [
        { body: { items: [comment(deferredReplyId, { parentId: fiveThreads[4]!.id, at: '2026-11-13T10:30:00Z' })] } },
      ],
    });
    const p2 = await new YouTubePublisher(APP, g2.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-14T00:00:00Z'),
      maxChats: 25,
      uncertainPages: p1.uncertainPages,
    });
    expect(p2.kind).toBe('ok');
    if (p2.kind !== 'ok') return;
    expect(p2.events.map((e) => e.messageId)).toContain(deferredReplyId);
    expect(p2.uncertainPages).toEqual({});
  });

  it('keeps saved pageTokens on retryable 5xx/network/null-body errors without spinning in Loop 2, stops on 429, and clears only on invalid/gone (#2331)', async () => {
    const tTarget = 'UgxRETRYTOKTTTTTTTTTTTTTTTTT';
    // Loop 1 hits 503 on heldForReview and network error on videoId; Loop 2 MUST NOT re-call them in the same poll (total 3 units, not 8).
    const gRetry = google({
      [LIST]: [
        { body: { items: [] } },
        refusal(503, 'backendError'),
        { network: true },
      ],
    });
    const retryRes = await adapter(gRetry.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tTarget, threadId: tTarget, postId: VIDEO }],
      uncertainPages: { heldPageToken: 'HELD_SAVED', targets: { [`video:${VIDEO}`]: 'VID_SAVED' } },
    });
    expect(retryRes.kind).toBe('ok');
    if (retryRes.kind !== 'ok') return;
    expect(retryRes.units).toBe(3);
    expect(retryRes.uncertainPages?.heldPageToken).toBe('HELD_SAVED');
    expect(retryRes.uncertainPages?.targets?.[`video:${VIDEO}`]).toBe('VID_SAVED');

    // 429 on heldForReview stops the entire poll immediately without calling fetchTargetPage (total 2 units, preserves complete: true and saved tokens).
    const gHeldRate = google({
      [LIST]: [
        { body: { items: [] } },
        refusal(429, 'rateLimitExceeded'),
      ],
    });
    const heldRateRes = await adapter(gHeldRate.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tTarget, threadId: tTarget, postId: VIDEO }],
      uncertainPages: { heldPageToken: 'HELD_SAVED', targets: { [`video:${VIDEO}`]: 'VID_SAVED' } },
    });
    expect(heldRateRes).toMatchObject({
      kind: 'ok',
      complete: true,
      units: 2,
      uncertainPages: { heldPageToken: 'HELD_SAVED', targets: { [`video:${VIDEO}`]: 'VID_SAVED' } },
    });

    // HTTP 200 with non-JSON body (null) also preserves saved tokens and does not spin Loop 2.
    const rawNull: Fetch = async (input) => {
      const url = new URL(input);
      if (url.searchParams.get('moderationStatus') || url.searchParams.get('videoId')) {
        return new Response('<html>', { status: 200 });
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const nullRes = await adapter(rawNull).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tTarget, threadId: tTarget, postId: VIDEO }],
      uncertainPages: { heldPageToken: 'HELD_NULL', targets: { [`video:${VIDEO}`]: 'VID_NULL' } },
    });
    expect(nullRes.kind).toBe('ok');
    if (nullRes.kind !== 'ok') return;
    expect(nullRes.units).toBe(3);
    expect(nullRes.uncertainPages?.heldPageToken).toBe('HELD_NULL');
    expect(nullRes.uncertainPages?.targets?.[`video:${VIDEO}`]).toBe('VID_NULL');

    const gGone = google({
      [LIST]: [
        { body: { items: [] } },
        refusal(400, 'invalidPageToken'),
        refusal(404, 'commentNotFound'),
      ],
    });
    const goneRes = await adapter(gGone.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tTarget, threadId: tTarget, postId: VIDEO }],
      uncertainPages: { heldPageToken: 'HELD_BAD', targets: { [`video:${VIDEO}`]: 'VID_GONE' } },
    });
    expect(goneRes.kind).toBe('ok');
    if (goneRes.kind !== 'ok') return;
    expect(goneRes.uncertainPages?.heldPageToken).toBeUndefined();
    expect(goneRes.uncertainPages?.targets?.[`video:${VIDEO}`]).toBeUndefined();
  });

  it('drops permanently deleted/forbidden deferredThreads (404/403) without blocking subsequent threads, and frees slots before adding newly deferred threads (#2331)', async () => {
    const fixedNow = () => new Date('2026-11-14T00:00:00Z');
    const pollSince = new Date('2026-11-12T00:00:00Z');
    const goneId = 'UgxDEFGONE404AAAAAAAAAAAAAAA';
    const forbiddenId = 'UgxDEFFORB403AAAAAAAAAAAAAAA';
    const goodDeferred = 'UgxDEFGOOD200AAAAAAAAAAAAAAA';
    const fullDeferred = Array.from({ length: 17 }, (_, i) => ({
      id: `UgxDEFFULL${String(i).padStart(2, '0')}AAAAAAAAAAAAAA`,
      videoId: VIDEO,
      since: pollSince.toISOString(),
    }));
    const sixNew = Array.from({ length: 6 }, (_, i) =>
      thread(`UgxNEWINC${String(i).padStart(2, '0')}AAAAAAAAAAAAAAA`, comment(`UgxNEWINC${String(i).padStart(2, '0')}AAAAAAAAAAAAAAA`, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }), [], 5),
    );
    // 1 main page (1 unit) -> refreshCap = 5.
    // Refresh slots run: goneId (404 -> dropped), forbiddenId (403 forbidden -> dropped), goodDeferred (200 -> drained), plus fullDeferred[0..1] (200 -> drained).
    // Remaining capacity in nextDeferred: 20 - 15 = 5 slots, enough to enqueue sixNew[0..4] cleanly!
    const { fetchImpl } = google({
      [LIST]: [{ body: { items: sixNew } }],
      'GET /youtube/v3/comments': [
        refusal(404, 'commentNotFound'),
        refusal(403, 'forbidden'),
        { body: { items: [comment(`${goodDeferred}.AAAAAAAAAAA`, { parentId: goodDeferred, at: '2026-11-13T10:00:00Z' })] } },
        { body: { items: [] } },
        { body: { items: [] } },
      ],
    });
    const res = await new YouTubePublisher(APP, fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: pollSince,
      maxChats: 25,
      uncertainPages: {
        deferredThreads: [
          { id: goneId, videoId: VIDEO, since: pollSince.toISOString() },
          { id: forbiddenId, videoId: VIDEO, since: pollSince.toISOString() },
          { id: goodDeferred, videoId: VIDEO, since: pollSince.toISOString() },
          ...fullDeferred,
        ],
      },
    });
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.events.map((e) => e.messageId)).toContain(`${goodDeferred}.AAAAAAAAAAA`);
    const ids = (res.uncertainPages?.deferredThreads ?? []).map((d) => d.id);
    expect(ids).not.toContain(goneId);
    expect(ids).not.toContain(forbiddenId);
    expect(ids).not.toContain(goodDeferred);
    expect(ids).toHaveLength(20);
    expect(ids).toEqual(expect.arrayContaining(sixNew.slice(0, 5).map((t) => t.id)));

    // Transient 5xx / rate-limit rotates the failing head deferredThread behind peers instead of starving them.
    const d1 = 'UgxDEFTRANSIENT1111111111111';
    const d2 = 'UgxDEFTRANSIENT2222222222222';
    const gTransient = google({
      [LIST]: [{ body: { items: [] } }],
      'GET /youtube/v3/comments': [refusal(503, 'backendError')],
    });
    const transientRes = await new YouTubePublisher(APP, gTransient.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: pollSince,
      maxChats: 25,
      uncertainPages: {
        deferredThreads: [
          { id: d1, videoId: VIDEO, since: pollSince.toISOString() },
          { id: d2, videoId: VIDEO, since: pollSince.toISOString() },
        ],
      },
    });
    expect(transientRes.kind).toBe('ok');
    if (transientRes.kind !== 'ok') return;
    expect((transientRes.uncertainPages?.deferredThreads ?? []).map((d) => d.id)).toEqual([d2, d1]);
  });

  it('clamps deferredThreads at the 7-day history floor, queues null-body refreshes at the back, pins batch while heldPageToken paginates, and stops immediately on auth error (#2331)', async () => {
    const fixedNow = () => new Date('2026-11-20T00:00:00Z');
    const staleDeferred = 'UgxDEFSTALEFLOORRRRRRRRRRRRR';
    const rTooOld = `${staleDeferred}.OLD99999999`;
    const rWithin7d = `${staleDeferred}.OK7D99999999`;
    const nullThread = 'UgxNULLREFRESHTTTTTTTTTTTTTT';
    const gFloor = google({
      [LIST]: [{ body: { items: [thread(nullThread, comment(nullThread, { moderationStatus: 'published', at: '2026-11-19T09:00:00Z' }), [], 5)] } }],
    });
    // First comments.list returns stale + recent replies for staleDeferred; second returns HTTP 200 HTML (null body) for nullThread.
    let cIdx = 0;
    const fetchFloor: Fetch = async (input, init) => {
      const url = new URL(input);
      if (url.pathname === '/youtube/v3/comments') {
        cIdx += 1;
        if (cIdx === 1) {
          return new Response(JSON.stringify({
            items: [
              comment(rTooOld, { parentId: staleDeferred, at: '2026-11-05T00:00:00Z' }),
              comment(rWithin7d, { parentId: staleDeferred, at: '2026-11-15T00:00:00Z' }),
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('<html>', { status: 200 });
      }
      return gFloor.fetchImpl(input, init);
    };
    const floorRes = await new YouTubePublisher(APP, fetchFloor, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-19T00:00:00Z'),
      maxChats: 25,
      uncertainPages: {
        deferredThreads: [{ id: staleDeferred, videoId: VIDEO, since: '2026-10-01T00:00:00Z' }],
      },
    });
    expect(floorRes.kind).toBe('ok');
    if (floorRes.kind !== 'ok') return;
    expect(floorRes.events.map((e) => e.messageId)).not.toContain(rTooOld);
    expect(floorRes.events.map((e) => e.messageId)).toContain(rWithin7d);
    expect(floorRes.uncertainPages?.deferredThreads?.map((d) => d.id)).toEqual([nullThread]);

    // When YOUTUBE_TOKEN (401) occurs during reply refresh, stop immediately without calling heldForReview / videoId.
    const tIncAuth = 'UgxINCAUTH401TTTTTTTTTTTTTTT';
    const gAuth = google({
      [LIST]: [{ body: { items: [thread(tIncAuth, comment(tIncAuth, { at: '2026-11-19T10:00:00Z' }), [], 5)] } }],
      'GET /youtube/v3/comments': [refusal(401, 'authError')],
    });
    const authRes = await new YouTubePublisher(APP, gAuth.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-19T00:00:00Z'),
      maxChats: 25,
      uncertainComments: [{ messageId: 'UgxUNCAUTHHHHHHHHHHHHHHHHHHH', threadId: 'UgxUNCAUTHHHHHHHHHHHHHHHHHHH', postId: VIDEO }],
    });
    expect(authRes.kind).toBe('ok');
    if (authRes.kind !== 'ok') return;
    expect(authRes.units).toBe(2);
    expect(gAuth.calls.filter((c) => c.route === LIST)).toHaveLength(1);

    // When heldForReview returns nextPageToken (and budget ends before draining page 2), uncertainCheckedUntil stays null to pin the batch.
    const tPinned = 'UgxPINNEDBATCHHHHHHHHHHHHHHH';
    const sevenPagesHeld = google({
      [LIST]: [
        { body: { items: [], nextPageToken: 'M2' } },
        { body: { items: [], nextPageToken: 'M3' } },
        { body: { items: [] } },
        { body: { items: [], nextPageToken: 'HELD_MORE' } },
        { body: { items: [] } },
        { body: { items: [], nextPageToken: 'HELD_STILL_MORE' } },
        { body: { items: [], nextPageToken: 'HELD_PAGE_4' } },
        { body: { items: [], nextPageToken: 'HELD_PAGE_5' } },
      ],
    });
    const pinnedRes = await new YouTubePublisher(APP, sevenPagesHeld.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-19T00:00:00Z'),
      maxChats: 25,
      uncertainComments: [{ messageId: tPinned, threadId: tPinned, postId: VIDEO }],
    });
    expect(pinnedRes.kind).toBe('ok');
    if (pinnedRes.kind !== 'ok') return;
    expect(pinnedRes.uncertainPages?.heldPageToken).toBe('HELD_PAGE_5');
    expect(pinnedRes.uncertainCheckedUntil).toBeNull();

    // 401 during heldForReview also stops immediately without spending units on fetchTargetPage.
    const gHeldAuth = google({
      [LIST]: [{ body: { items: [] } }, refusal(401, 'authError')],
    });
    const heldAuthRes = await new YouTubePublisher(APP, gHeldAuth.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-19T00:00:00Z'),
      maxChats: 25,
      uncertainComments: [{ messageId: tPinned, threadId: tPinned, postId: VIDEO }],
    });
    expect(heldAuthRes.kind).toBe('ok');
    if (heldAuthRes.kind !== 'ok') return;
    expect(heldAuthRes.units).toBe(2);
    expect(gHeldAuth.calls.filter((c) => c.route === LIST)).toHaveLength(2);
  });

  it('marks deferredOnly replies existingOnly, preserves full 20-thread deferred slots on errors, and emits confirmed page siblings across batches (#2331)', async () => {
    const fixedHistoryNow = () => new Date('2026-11-19T00:00:00Z');
    const fixedAdapter = (fetchImpl: Fetch) => new YouTubePublisher(APP, fetchImpl, fixedHistoryNow).conversations;
    const tDefOnly = 'UgxDEFONLYTHREADDDDDDDDDDDDD';
    const rDefOnly = `${tDefOnly}.R0000000001`;
    const tMainInc = 'UgxMAININCTHREADDDDDDDDDDDDD';
    const rMainInc = `${tMainInc}.R0000000002`;
    // 1) Replies fetched from deferredThreads not seen on main pages carry existingOnly: true, while main-page incomplete threads do not.
    const gExisting = google({
      [LIST]: [
        { body: { items: [thread(tMainInc, comment(tMainInc, { moderationStatus: 'published', at: '2026-11-13T09:05:00Z' }), [], 2)] } },
      ],
      'GET /youtube/v3/comments': [
        { body: { items: [comment(rDefOnly, { parentId: tDefOnly, moderationStatus: 'published', at: '2026-11-13T09:03:00Z' })] } },
        { body: { items: [comment(rMainInc, { parentId: tMainInc, moderationStatus: 'published', at: '2026-11-13T09:06:00Z' })] } },
      ],
    });
    const existingRes = await fixedAdapter(gExisting.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainPages: {
        deferredThreads: [{ id: tDefOnly, videoId: VIDEO, since: '2026-11-13T08:00:00Z' }],
      },
    });
    expect(existingRes.kind).toBe('ok');
    if (existingRes.kind !== 'ok') return;
    expect(existingRes.events.find((e) => e.messageId === rDefOnly)?.existingOnly).toBe(true);
    expect(existingRes.events.find((e) => e.messageId === rMainInc)?.existingOnly).toBeUndefined();

    // 2) Full 20-thread deferredThreads buffer keeps existing slots ahead of new overflow when item 0 gets null body or transient 503.
    const full20 = Array.from({ length: 20 }, (_, i) => ({
      id: `UgxDF${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`,
      videoId: VIDEO,
      since: '2026-11-13T08:00:00Z',
    }));
    const newOverflow = Array.from({ length: 2 }, (_, i) =>
      thread(`UgxNW${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, comment(`UgxNW${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`, { at: '2026-11-13T09:05:00Z' }), [], 3),
    );
    const gFull = google({
      [LIST]: [{ body: { items: newOverflow } }],
      'GET /youtube/v3/comments': [
        { body: null },
        refusal(503, 'backendError'),
      ],
    });
    const fullRes = await fixedAdapter(gFull.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainPages: { deferredThreads: full20 },
    });
    expect(fullRes.kind).toBe('ok');
    if (fullRes.kind !== 'ok') return;
    const nextDefIds = (fullRes.uncertainPages?.deferredThreads ?? []).map((d) => d.id);
    expect(nextDefIds).toHaveLength(20);
    expect(nextDefIds).toContain(full20[0]!.id);
    expect(nextDefIds).toContain(full20[1]!.id);
    expect(nextDefIds).not.toContain(newOverflow[0]!.id);

    // 3) fetchTargetPage emits hiddenOnly: true for all confirmed comments on that page so later-batch uncertain comments on video:V1 also resolve.
    const tBatch1 = 'UgxBATCHONEUNCRTTTTTTTTTTTTT';
    const tBatch2Sibling = 'UgxBATCHTWOSIBLINGGGGGGGGGGG';
    const tBatch2Reply = `${tBatch1}.R9999999999`;
    const gSibling = google({
      [LIST]: [
        { body: { items: [] } },
        { body: { items: [] } },
        {
          body: {
            items: [
              thread(tBatch1, comment(tBatch1, { moderationStatus: 'published', at: '2026-10-01T00:00:00Z' })),
              thread(tBatch2Sibling, comment(tBatch2Sibling, { moderationStatus: 'published', at: '2026-10-01T00:00:00Z' })),
            ],
            nextPageToken: 'VID_P2',
          },
        },
        {
          body: {
            items: [
              thread(tBatch1, comment(tBatch1, { moderationStatus: 'published', at: '2026-10-01T00:00:00Z' })),
              thread(tBatch2Sibling, comment(tBatch2Sibling, { moderationStatus: 'published', at: '2026-10-01T00:00:00Z' })),
            ],
          },
        },
      ],
      'GET /youtube/v3/comments': [
        {
          body: {
            items: [
              comment(tBatch2Reply, { parentId: tBatch1, moderationStatus: 'heldForReview', at: '2026-10-01T00:05:00Z' }),
            ],
          },
        },
      ],
    });
    const siblingRes = await fixedAdapter(gSibling.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: 'UgxMISSINGONP2DDDDDDDDDDDDDD', threadId: 'UgxMISSINGONP2DDDDDDDDDDDDDD', postId: VIDEO },
        { messageId: 'UgxWANTEDREPLYMISSINGGGGGGGG', threadId: tBatch1, postId: VIDEO },
      ],
      uncertainPages: { targets: { [`video:${VIDEO}`]: 'VID_P1' } },
    });
    expect(siblingRes.kind).toBe('ok');
    if (siblingRes.kind !== 'ok') return;
    expect(siblingRes.events.find((e) => e.messageId === tBatch2Sibling)).toMatchObject({ hidden: false, hiddenOnly: true });
    expect(siblingRes.events.find((e) => e.messageId === tBatch2Reply)).toMatchObject({ hidden: true, hiddenOnly: true });

    // 4) 429 rateLimitExceeded during reply refresh stops immediately without calling heldForReview/fetchTargetPage.
    const tRateInc1 = 'UgxRATEINCTHREADONEAAAAAAAAA';
    const tRateInc2 = 'UgxRATEINCTHREADTWOAAAAAAAAA';
    const tRateUncertain = 'UgxRATEUNCERTAINNNNNNNNNNNNN';
    const gRateRefresh = google({
      [LIST]: [
        {
          body: {
            items: [
              thread(tRateInc1, comment(tRateInc1, { at: '2026-11-13T09:05:00Z' }), [], 2),
              thread(tRateInc2, comment(tRateInc2, { at: '2026-11-13T09:04:00Z' }), [], 2),
            ],
          },
        },
      ],
      'GET /youtube/v3/comments': [refusal(429, 'rateLimitExceeded')],
    });
    const rateRefreshRes = await fixedAdapter(gRateRefresh.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [{ messageId: tRateUncertain, threadId: tRateUncertain, postId: VIDEO }],
    });
    expect(rateRefreshRes.kind).toBe('ok');
    if (rateRefreshRes.kind !== 'ok') return;
    expect(rateRefreshRes.complete).toBe(false);
    expect(rateRefreshRes.units).toBe(2);
    expect(gRateRefresh.calls.filter((c) => c.route === LIST)).toHaveLength(1);
    expect(rateRefreshRes.uncertainPages?.deferredThreads?.map((d) => d.id)).toEqual([tRateInc2, tRateInc1]);

    // 5) Even when events.length === 0 (empty main page), partial deferredThreads progress is returned on kind: 'failed' after 429.
    const dZero1 = { id: 'UgxDZEROONEAAAAAAAAAAAAAAAAA', videoId: VIDEO, since: '2026-11-13T08:00:00.000Z' };
    const dZero2 = { id: 'UgxDZEROTWOAAAAAAAAAAAAAAAAA', videoId: VIDEO, since: '2026-11-13T08:00:00.000Z' };
    const gZeroRate = google({
      [LIST]: [{ body: { items: [] } }],
      'GET /youtube/v3/comments': [
        { body: { items: [] } },
        refusal(429, 'rateLimitExceeded'),
      ],
    });
    const zeroRateRes = await fixedAdapter(gZeroRate.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-14T00:00:00.000Z'),
      maxChats: 25,
      uncertainPages: { deferredThreads: [dZero1, dZero2] },
    });
    expect(zeroRateRes).toMatchObject({
      kind: 'failed',
      retry: true,
      code: 'YOUTUBE_RATE_LIMIT',
      units: 3,
      uncertainPages: { deferredThreads: [dZero2] },
    });

    // 6) 404 marks uncheckableTargets permanent: true, 403 commentsDisabled marks permanent: false, and 400 with a saved pageToken clears only the token.
    const tGoneTop = 'UgxGONETOPPPPPPPPPPPPPPPPPPP';
    const tOffThread = 'UgxOFFTHREADDDDDDDDDDDDDDDDD';
    const tOffReply = `${tOffThread}.R0000000001`;
    const tStaleTokTop = 'UgxSTALETOKTOPPPPPPPPPPPPPPP';
    const OTHER_VIDEO = 'oHg5SJYRHA0';
    const gGone = google({
      [LIST]: [
        { body: { items: [] } },
        { body: { items: [] } },
        refusal(404, 'commentNotFound'),
        refusal(400, 'invalidPageToken'),
      ],
      'GET /youtube/v3/comments': [
        refusal(403, 'commentsDisabled'),
      ],
    });
    const goneRes = await fixedAdapter(gGone.fetchImpl).history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: SINCE,
      maxChats: 25,
      uncertainComments: [
        { messageId: tGoneTop, threadId: tGoneTop, postId: VIDEO },
        { messageId: tOffReply, threadId: tOffThread, postId: VIDEO },
        { messageId: tStaleTokTop, threadId: tStaleTokTop, postId: OTHER_VIDEO },
      ],
      uncertainPages: { targets: { [`video:${OTHER_VIDEO}`]: 'EXPIRED_TOK' } },
    });
    expect(goneRes).toMatchObject({
      kind: 'ok',
      complete: true,
      uncheckableTargets: [
        { target: `video:${VIDEO}`, messageIds: [tGoneTop], permanent: true },
        { target: `thread:${tOffThread}`, messageIds: [tOffReply], permanent: false },
      ],
    });
    if (goneRes.kind !== 'ok') return;
    expect(goneRes.events).toHaveLength(0);
    expect(goneRes.uncertainPages?.targets).toBeUndefined();
  });
});

describe('YouTubeConversations.reply (#3134)', () => {
  const input = (over: Record<string, unknown> = {}) => ({ externalAccountId: CHANNEL, secret: SECRET, kind: 'comment_thread' as const, threadId: THREAD, postId: VIDEO, contactId: OTHER, text: 'Dạ bột mì số 11 ạ', callKey: 'call-1', ...over });

  it('answers a thread with comments.insert under its top-level comment, once, and returns the new comment id', async () => {
    const { fetchImpl, calls } = google({ 'POST /youtube/v3/comments': [{ body: { id: `${THREAD}.9aBcDeFgHiJ` } }] });
    expect(await adapter(fetchImpl).reply(input())).toEqual({ kind: 'accepted', externalId: `${THREAD}.9aBcDeFgHiJ` });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.searchParams.get('part')).toBe('snippet');
    expect(calls[0]?.body).toEqual({ snippet: { parentId: THREAD, textOriginal: 'Dạ bột mì số 11 ạ' } });
  });

  it('refuses a bad input before any call, and names the platform refusals for a person', async () => {
    const none = google({});
    const a = adapter(none.fetchImpl);
    expect(await a.reply(input({ text: '   ' }))).toMatchObject({ kind: 'rejected', code: 'EMPTY' });
    expect(await a.reply(input({ text: 'x'.repeat(10_001) }))).toMatchObject({ kind: 'rejected', code: 'YOUTUBE_TEXT_LENGTH' });
    expect(await a.reply(input({ threadId: '../x' }))).toMatchObject({ kind: 'rejected', code: 'BAD_COMMENT_ID' });
    expect(await a.reply(input({ externalAccountId: 'x' }))).toMatchObject({ kind: 'rejected', code: 'BAD_ACCOUNT_ID' });
    expect(await a.reply(input({ secret: '{}' }))).toMatchObject({ kind: 'rejected', error: 'token_expired', code: 'NO_TOKEN' });
    expect(none.calls).toHaveLength(0);
    const cases: [Answer, string, string][] = [
      [refusal(403, 'quotaExceeded'), 'rate_limited', 'YOUTUBE_QUOTA'],
      [refusal(403, 'insufficientPermissions'), 'permission', 'YOUTUBE_RECONNECT'],
      [refusal(403, 'commentsDisabled'), 'bad_request', 'YOUTUBE_COMMENTS_OFF'],
      [refusal(404, 'commentNotFound'), 'bad_request', 'YOUTUBE_COMMENT_GONE'],
      [refusal(401, 'authError'), 'token_expired', 'YOUTUBE_TOKEN'],
    ];
    for (const [answer, error, code] of cases) {
      const { fetchImpl } = google({ 'POST /youtube/v3/comments': [answer] });
      expect(await adapter(fetchImpl).reply(input())).toMatchObject({ kind: 'rejected', error, code });
    }
    // A spent quota says when sending may be tried again.
    const quota = await adapter(google({ 'POST /youtube/v3/comments': [refusal(403, 'quotaExceeded')] }).fetchImpl).reply(input());
    expect(quota.kind === 'rejected' && quota.retryAt instanceof Date && quota.retryAt.getTime() > Date.now()).toBe(true);
  });

  it('leaves an unclear answer unclear (a person settles it) and never repeats the call', async () => {
    for (const answer of [{ network: true } as Answer, refusal(503, 'backendError'), { body: {} } as Answer]) {
      const { fetchImpl, calls } = google({ 'POST /youtube/v3/comments': [answer] });
      expect((await adapter(fetchImpl).reply(input())).kind).toBe('unknown');
      expect(calls).toHaveLength(1);
    }
  });
});

// Hide and show (#3808): `comments.setModerationStatus`, read from the official page on 2026-11-19: POST with query parameters and no body, scope
// youtube.force-ssl, 50 units, HTTP 204. `rejected` cannot be undone ("You can't change a rejected comment to published"), so Hide is `heldForReview`.
describe('YouTubeConversations.hide (#3808)', () => {
  const MODERATE = 'POST /youtube/v3/comments/setModerationStatus';
  const input = (over: Record<string, unknown> = {}) => ({ externalAccountId: CHANNEL, secret: SECRET, externalMessageId: THREAD, hidden: true, callKey: 'hide-1', ...over });
  const noContent = (): Answer => ({ status: 204 });

  it('holds a comment for review to hide it and publishes it to show it again, each one call with no body', async () => {
    const { fetchImpl, calls } = google({ [MODERATE]: [noContent(), noContent()] });
    const a = adapter(fetchImpl);
    expect(await a.hide(input())).toEqual({ kind: 'done' });
    expect(await a.hide(input({ hidden: false }))).toEqual({ kind: 'done' });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url.searchParams.get('id')).toBe(THREAD);
    expect(calls[0]?.url.searchParams.get('moderationStatus')).toBe('heldForReview');
    expect(calls[1]?.url.searchParams.get('moderationStatus')).toBe('published');
    // Never `rejected` (it cannot be undone) and never a ban of the author; nothing in the body, the bearer token in the header.
    for (const call of calls) {
      expect(call.url.searchParams.has('banAuthor')).toBe(false);
      expect(call.body).toBeUndefined();
      expect(call.auth).toBe('Bearer ya29.token-1');
    }
  });

  it('answers a reply of a thread by its own comment id', async () => {
    const { fetchImpl, calls } = google({ [MODERATE]: [noContent()] });
    expect(await adapter(fetchImpl).hide(input({ externalMessageId: `${THREAD}.9aBcDeFgHiJ` }))).toEqual({ kind: 'done' });
    expect(calls[0]?.url.searchParams.get('id')).toBe(`${THREAD}.9aBcDeFgHiJ`);
  });

  it('refuses a bad input before any call', async () => {
    const none = google({});
    const a = adapter(none.fetchImpl);
    expect(await a.hide(input({ externalMessageId: '../x' }))).toMatchObject({ kind: 'rejected', code: 'BAD_COMMENT_ID' });
    expect(await a.hide(input({ externalMessageId: `${THREAD}&moderationStatus=rejected` }))).toMatchObject({ kind: 'rejected', code: 'BAD_COMMENT_ID' });
    expect(await a.hide(input({ externalAccountId: 'x' }))).toMatchObject({ kind: 'rejected', code: 'BAD_ACCOUNT_ID' });
    expect(await a.hide(input({ secret: '{}' }))).toMatchObject({ kind: 'rejected', error: 'token_expired', code: 'NO_TOKEN' });
    expect(none.calls).toHaveLength(0);
  });

  it('names the platform refusals for a person', async () => {
    const cases: [Answer, string, string][] = [
      [refusal(403, 'quotaExceeded'), 'rate_limited', 'YOUTUBE_QUOTA'],
      [refusal(403, 'insufficientPermissions'), 'permission', 'YOUTUBE_RECONNECT'],
      [refusal(403, 'forbidden'), 'permission', 'YOUTUBE_FORBIDDEN'],
      [refusal(404, 'commentNotFound'), 'bad_request', 'YOUTUBE_COMMENT_GONE'],
      [refusal(400, 'processingFailure'), 'bad_request', 'YOUTUBE_BAD_REQUEST'],
      [refusal(401, 'authError'), 'token_expired', 'YOUTUBE_TOKEN'],
    ];
    for (const [answer, error, code] of cases) {
      const { fetchImpl } = google({ [MODERATE]: [answer] });
      expect(await adapter(fetchImpl).hide(input())).toMatchObject({ kind: 'rejected', error, code });
    }
    // A spent quota says when it may be tried again.
    const quota = await adapter(google({ [MODERATE]: [refusal(403, 'quotaExceeded')] }).fetchImpl).hide(input());
    expect(quota.kind === 'rejected' && quota.retryAt instanceof Date && quota.retryAt.getTime() > Date.now()).toBe(true);
  });

  it('leaves an unclear answer unclear, for the job to ask again (the same status twice is one state)', async () => {
    for (const answer of [{ network: true } as Answer, refusal(503, 'backendError')]) {
      const { fetchImpl, calls } = google({ [MODERATE]: [answer] });
      expect((await adapter(fetchImpl).hide(input())).kind).toBe('unknown');
      expect(calls).toHaveLength(1);
    }
  });
});

describe('YouTubeConversations.history continues a thread past its first 100 replies (#3143)', () => {
  const fixedNow = () => new Date('2026-11-14T00:00:00Z');
  const BIG = 'UgxBIGTHREADDDDDDDDDDDDDDDDDD';
  const COMMENTS = 'GET /youtube/v3/comments';
  const replyIds = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `${BIG}.R${String(from + i).padStart(4, '0')}xx`);
  const repliesOf = (ids: string[]) => ids.map((id) => comment(id, { parentId: BIG, at: '2026-11-13T10:00:00Z' }));

  it('keeps the thread and the reply page token for the next poll, reads the rest then, and clears the gap only when the last page is read', async () => {
    const poll1Since = new Date('2026-11-12T00:00:00Z');
    const g1 = google({
      [LIST]: [{ body: { items: [thread(BIG, comment(BIG, { at: '2026-11-13T09:00:00Z' }), [], 250)] } }],
      [COMMENTS]: [{ body: { items: repliesOf(replyIds(0, 100)), nextPageToken: 'REPLIES_P2' } }],
    });
    const p1 = await new YouTubePublisher(APP, g1.fetchImpl, fixedNow).conversations.history({ externalAccountId: CHANNEL, secret: SECRET, since: poll1Since, maxChats: 25 });
    expect(p1.kind).toBe('ok');
    if (p1.kind !== 'ok') return;
    // The first 100 replies are returned, the pass says it is incomplete, and the thread is remembered with where it stopped.
    expect(p1.events.filter((e) => e.direction === 'in' && e.messageId !== BIG)).toHaveLength(100);
    expect(p1.complete).toBe(false);
    expect(p1.uncertainPages?.deferredThreads).toEqual([{ id: BIG, videoId: VIDEO, since: poll1Since.toISOString(), pageToken: 'REPLIES_P2' }]);

    // The next poll starts after the thread's top-level comment (the cursor moved on), so the list no longer shows it; the continuation still reads page 2,
    // keeps going when that page has a next one too, and the last page clears the thread.
    const g2 = google({
      [LIST]: [{ body: { items: [] } }],
      [COMMENTS]: [{ body: { items: repliesOf(replyIds(100, 200)), nextPageToken: 'REPLIES_P3' } }],
    });
    const p2 = await new YouTubePublisher(APP, g2.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-14T00:00:00Z'),
      maxChats: 25,
      uncertainPages: p1.uncertainPages,
    });
    expect(p2.kind).toBe('ok');
    if (p2.kind !== 'ok') return;
    expect(new URL(g2.calls.find((c) => c.route === COMMENTS)!.url).searchParams.get('pageToken')).toBe('REPLIES_P2');
    expect(p2.events).toHaveLength(100);
    // A reply to a thread the core already holds; a reply never opens a thread by itself here.
    expect(p2.events.every((e) => e.existingOnly === true)).toBe(true);
    expect(p2.complete).toBe(false);
    expect(p2.uncertainPages?.deferredThreads).toEqual([{ id: BIG, videoId: VIDEO, since: poll1Since.toISOString(), pageToken: 'REPLIES_P3' }]);

    const g3 = google({ [LIST]: [{ body: { items: [] } }], [COMMENTS]: [{ body: { items: repliesOf(replyIds(200, 250)) } }] });
    const p3 = await new YouTubePublisher(APP, g3.fetchImpl, fixedNow).conversations.history({
      externalAccountId: CHANNEL,
      secret: SECRET,
      since: new Date('2026-11-14T01:00:00Z'),
      maxChats: 25,
      uncertainPages: p2.uncertainPages,
    });
    expect(p3.kind).toBe('ok');
    if (p3.kind !== 'ok') return;
    expect(new URL(g3.calls.find((c) => c.route === COMMENTS)!.url).searchParams.get('pageToken')).toBe('REPLIES_P3');
    expect(p3.events).toHaveLength(50);
    expect(p3.complete).toBe(true);
    expect(p3.uncertainPages).toEqual({});
    // 250 replies in all, each once.
    const all = new Set([...p1.events, ...p2.events, ...p3.events].filter((e) => e.messageId !== BIG).map((e) => e.messageId));
    expect(all.size).toBe(250);
  });

  it('keeps the page token across a transient failure, and restarts a thread from its first page when the platform refuses the token', async () => {
    const since = new Date('2026-11-12T00:00:00Z');
    const stuck = { id: BIG, videoId: VIDEO, since: since.toISOString(), pageToken: 'REPLIES_P2' };
    const transient = google({ [LIST]: [{ body: { items: [] } }], [COMMENTS]: [{ status: 503, body: { error: { code: 503, message: 'x', errors: [{ reason: 'backendError' }] } } }] });
    const t = await new YouTubePublisher(APP, transient.fetchImpl, fixedNow).conversations.history({ externalAccountId: CHANNEL, secret: SECRET, since: new Date('2026-11-14T00:00:00Z'), maxChats: 25, uncertainPages: { deferredThreads: [stuck] } });
    expect(t.kind).toBe('ok');
    if (t.kind !== 'ok') return;
    expect(t.uncertainPages?.deferredThreads).toEqual([stuck]);

    const refused = google({ [LIST]: [{ body: { items: [] } }], [COMMENTS]: [refusal(400, 'invalidPageToken')] });
    const r = await new YouTubePublisher(APP, refused.fetchImpl, fixedNow).conversations.history({ externalAccountId: CHANNEL, secret: SECRET, since: new Date('2026-11-14T00:00:00Z'), maxChats: 25, uncertainPages: { deferredThreads: [stuck] } });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(r.complete).toBe(false);
    expect(r.uncertainPages?.deferredThreads).toEqual([{ id: BIG, videoId: VIDEO, since: since.toISOString() }]);
  });
});
