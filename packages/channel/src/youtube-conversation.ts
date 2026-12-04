// SPDX-License-Identifier: AGPL-3.0-only
// Comments on the business's own YouTube channel in the conversation core (issue #3134, plan docs/plan/conversations-channels.md section 4.5).
// YouTube has no push for comments and meters its Data API in quota units per Google project, so this adapter reads (`history`, the poll), answers
// (`reply`) and hides or shows a comment (`hide`, #3808); the kernel decides when to poll, within the connection's daily unit budget, and counts the units
// each call says it spent.
// The platform facts of the poll and the reply are tagged in the plan: none was read from the official page (the build session's network denied
// developers.google.com), so the field names and the cost of those requests are [M]/[O] until docs/runbooks/youtube-conversations-live-check.md settles
// them. The facts of `hide` were read from the official page of comments.setModerationStatus (2026-11-19, #3808): see the comment on the method.
import type { ConversationAdapter, ConversationCallResult, ConversationHideInput, ConversationHideResult, ConversationHistoryInput, ConversationHistoryResult, ConversationReplyInput, ConversationUncheckableTarget, ConversationUncertainPageState, InboundConversationEvent } from './conversation.ts';

// YouTube's own limit on a comment [U]; the core's reply is shorter (CONVERSATION_REPLY_MAX), so this is the adapter's own last check.
export const YOUTUBE_COMMENT_TEXT_MAX = 10_000;
// The scope reading and answering comments needs (the connect dialog already asks for it, #791); a grant without it is told to reconnect.
export const YOUTUBE_COMMENT_SCOPE_ID = 'https://www.googleapis.com/auth/youtube.force-ssl';

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
// A comment's id is URL-safe base64 (a thread's is its top-level comment's; a reply's adds `.` and a suffix).
const COMMENT_ID = /^[A-Za-z0-9_.-]{10,160}$/;
const PAGE_TOKEN_MAX = 200;
const NAME_MAX = 200;
const TEXT_MAX = 20_000;
const NO_TEXT = '[Khách gửi bình luận không có chữ]';
const OWN_NO_TEXT = '[Kênh đã gửi bình luận không có chữ]';
// One poll reads at most this many pages of 100 threads, and refreshes the replies of at most this many threads that have more than the answer holds;
// each request is one unit, so a poll costs at most PAGES + REFRESHES (YOUTUBE_POLL_MAX_UNITS in the contract is the budget gate's figure).
export const YOUTUBE_POLL_PAGES_MAX = 3;
export const YOUTUBE_REPLY_REFRESH_MAX = 5;
const API = 'https://www.googleapis.com/youtube/v3';
const QUOTA_REASONS = ['quotaExceeded', 'dailyLimitExceeded'];
const MAX_UNCERTAIN_PAGE_TARGETS = 50;
const MAX_DEFERRED_THREADS = 20;
const UNCERTAIN_TARGET_KEY = /^(thread:[A-Za-z0-9_.-]{10,160}|video:[A-Za-z0-9_-]{11})$/;
const validPageToken = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' && value.length <= PAGE_TOKEN_MAX ? value : null;
const isRetryablePageError = (c: Classified): boolean =>
  c.result.kind === 'unknown' ||
  (c.result.kind === 'rejected' &&
    (c.result.error === 'rate_limited' || c.result.error === 'transient' || c.result.error === 'token_expired'));

// What the adapter needs of the Google client, so this file does not import youtube.ts (which builds it).
export interface YouTubeConversationApi {
  call<T>(method: 'GET' | 'POST', url: string, token: string, options?: { json?: unknown; timeoutMs?: number }): Promise<{ body: T | null }>;
  // The platform's refusal behind an error (its HTTP status and reason), or null for anything else (a network failure, a timeout).
  refusal(error: unknown): { status: number; reason: string | undefined } | null;
  // The access token inside the opened credential, or null.
  token(secret: string): string | null;
  // When the day's quota resets (the next midnight Pacific time).
  quotaResetAt(): Date;
  // Clock for validating upstream comment timestamps; defaults to wall clock when omitted (#3149).
  now?: (() => Date) | undefined;
}

interface Classified {
  result: { kind: 'rejected'; error: 'token_expired' | 'permission' | 'bad_request' | 'rate_limited' | 'transient'; code: string; retryAt?: Date } | { kind: 'unknown'; code: string };
  // The project's daily quota is spent: nothing is asked of it before the reset.
  quota: boolean;
}

function classify(api: YouTubeConversationApi, error: unknown): Classified {
  const refusal = api.refusal(error);
  if (!refusal) return { result: { kind: 'unknown', code: 'NETWORK' }, quota: false };
  const { status, reason } = refusal;
  if (status >= 500 || status < 400) return { result: { kind: 'unknown', code: reason ?? `HTTP_${status}` }, quota: false };
  if (status === 401) return { result: { kind: 'rejected', error: 'token_expired', code: 'YOUTUBE_TOKEN' }, quota: false };
  if (QUOTA_REASONS.includes(reason ?? '')) return { result: { kind: 'rejected', error: 'rate_limited', code: 'YOUTUBE_QUOTA', retryAt: api.quotaResetAt() }, quota: true };
  if (status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') return { result: { kind: 'rejected', error: 'rate_limited', code: 'YOUTUBE_RATE_LIMIT' }, quota: false };
  if (status === 403) {
    if (reason === 'insufficientPermissions' || reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return { result: { kind: 'rejected', error: 'permission', code: 'YOUTUBE_RECONNECT' }, quota: false };
    if (reason === 'commentsDisabled') return { result: { kind: 'rejected', error: 'bad_request', code: 'YOUTUBE_COMMENTS_OFF' }, quota: false };
    return { result: { kind: 'rejected', error: 'permission', code: 'YOUTUBE_FORBIDDEN' }, quota: false };
  }
  if (status === 404) return { result: { kind: 'rejected', error: 'bad_request', code: 'YOUTUBE_COMMENT_GONE' }, quota: false };
  if (reason === 'commentTextTooLong' || reason === 'invalidCommentText') return { result: { kind: 'rejected', error: 'bad_request', code: 'YOUTUBE_TEXT_LENGTH' }, quota: false };
  return { result: { kind: 'rejected', error: 'bad_request', code: 'YOUTUBE_BAD_REQUEST' }, quota: false };
}

const clean = (value: string): string => value.replaceAll('\u0000', '');
const timeOf = (value: unknown, nowMs: number): string | null => {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  // YouTube's comments start in 2005; nothing more than a day ahead.
  return Number.isFinite(ms) && ms >= Date.UTC(2005, 0, 1) && ms <= nowMs + 86_400_000 ? new Date(ms).toISOString() : null;
};

interface CommentResource {
  id?: unknown;
  snippet?: {
    authorDisplayName?: unknown;
    authorChannelId?: { value?: unknown } | null;
    textDisplay?: unknown;
    textOriginal?: unknown;
    publishedAt?: unknown;
    parentId?: unknown;
    videoId?: unknown;
    moderationStatus?: unknown;
  };
}
interface ThreadResource {
  id?: unknown;
  snippet?: { videoId?: unknown; channelId?: unknown; topLevelComment?: CommentResource; totalReplyCount?: unknown };
  replies?: { comments?: CommentResource[] };
}
interface ListAnswer<T> {
  items?: T[];
  nextPageToken?: unknown;
}

// One comment as an event: the thread is the top-level comment's id, the post the video. The channel's own comments are the business's (`out`);
// the author's channel id is the customer's external id (class pii), and the display name is what YouTube shows.
function eventOf(accountId: string, threadId: string, videoId: string, comment: CommentResource | undefined, nowMs: number): InboundConversationEvent | null {
  const id = typeof comment?.id === 'string' ? comment.id : '';
  const at = timeOf(comment?.snippet?.publishedAt, nowMs);
  if (!comment || !COMMENT_ID.test(id) || !at) return null;
  const authorId = typeof comment.snippet?.authorChannelId?.value === 'string' ? comment.snippet.authorChannelId.value : '';
  const own = authorId === accountId;
  const name = typeof comment.snippet?.authorDisplayName === 'string' ? clean(comment.snippet.authorDisplayName).trim().slice(0, NAME_MAX) : '';
  const raw = typeof comment.snippet?.textDisplay === 'string' ? comment.snippet.textDisplay : typeof comment.snippet?.textOriginal === 'string' ? comment.snippet.textOriginal : '';
  const text = clean(raw).slice(0, TEXT_MAX);
  const modStatus = typeof comment.snippet?.moderationStatus === 'string' ? comment.snippet.moderationStatus : '';
  const hidden = modStatus === 'published' ? false : modStatus === 'heldForReview' || modStatus === 'rejected' ? true : undefined;
  return {
    kind: 'comment_thread',
    threadId,
    postId: videoId,
    messageId: id,
    direction: own ? 'out' : 'in',
    contact: { id: own || !CHANNEL_ID.test(authorId) ? `commenter:${threadId}` : authorId, ...(!own && name !== '' && CHANNEL_ID.test(authorId) ? { name } : {}) },
    text: text.trim() !== '' ? text : own ? OWN_NO_TEXT : NO_TEXT,
    at,
    ...(hidden !== undefined ? { hidden } : {}),
  };
}

const sortEvents = (events: InboundConversationEvent[]): InboundConversationEvent[] =>
  events
    .map((event, i) => ({ event, i }))
    .sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at) || (a.event.threadId === a.event.messageId ? 0 : 1) - (b.event.threadId === b.event.messageId ? 0 : 1) || a.i - b.i)
    .map(({ event }) => event);

export class YouTubeConversations implements ConversationAdapter {
  readonly provider = 'youtube' as const;
  private readonly api: YouTubeConversationApi;

  constructor(api: YouTubeConversationApi) {
    this.api = api;
  }

  // A reply to a comment (`comments.insert` with `parentId`, 50 quota units [O]); YouTube keeps replies one level deep, so the parent is always the
  // thread's top-level comment. The call has no idempotency key: it is never repeated after an unclear answer (the caller does not), and the answer
  // carries the new comment's id.
  async reply(input: ConversationReplyInput): Promise<ConversationCallResult> {
    const token = this.api.token(input.secret);
    if (!token) return { kind: 'rejected', error: 'token_expired', code: 'NO_TOKEN' };
    if (!CHANNEL_ID.test(input.externalAccountId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_ACCOUNT_ID' };
    if (!COMMENT_ID.test(input.threadId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_COMMENT_ID' };
    if (input.text.trim().length === 0) return { kind: 'rejected', error: 'bad_request', code: 'EMPTY' };
    if (input.text.length > YOUTUBE_COMMENT_TEXT_MAX) return { kind: 'rejected', error: 'bad_request', code: 'YOUTUBE_TEXT_LENGTH' };
    try {
      const answer = await this.api.call<{ id?: unknown }>('POST', `${API}/comments?part=snippet`, token, { json: { snippet: { parentId: input.threadId, textOriginal: input.text } } });
      const id = answer.body?.id;
      if (typeof id !== 'string' || !COMMENT_ID.test(id)) return { kind: 'unknown', code: 'NO_COMMENT_ID' };
      return { kind: 'accepted', externalId: id };
    } catch (error) {
      return classify(this.api, error).result;
    }
  }

  // Hiding and showing a comment (`comments.setModerationStatus`, issue #3808). Facts from the official page: a POST with no body and the query `id` (the
  // comment ids, up to 50) and `moderationStatus`; the caller must be the owner of the channel or video the comment is on (every comment this adapter reads is
  // on the connected channel's own videos); scope `youtube.force-ssl` (the comment scope the connection already holds for the poll and the reply); 50 quota
  // units; HTTP 204 without a body. The statuses are `heldForReview`, `published` and `rejected`, and "You can't change a rejected comment to published":
  // `rejected` is therefore never sent, because a hide the person cannot take back is not the Hide button. Hide is `heldForReview` (the comment leaves the
  // page and waits in YouTube Studio's held-for-review list) and Show again is `published`, so each is the undo of the other. `banAuthor` is never sent: a
  // person who wants a commenter banned does it in YouTube Studio. The same status twice is the same state, so the call is idempotent and the kernel may repeat it.
  async hide(input: ConversationHideInput): Promise<ConversationHideResult> {
    const token = this.api.token(input.secret);
    if (!token) return { kind: 'rejected', error: 'token_expired', code: 'NO_TOKEN' };
    if (!CHANNEL_ID.test(input.externalAccountId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_ACCOUNT_ID' };
    if (!COMMENT_ID.test(input.externalMessageId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_COMMENT_ID' };
    try {
      await this.api.call('POST', `${API}/comments/setModerationStatus?id=${encodeURIComponent(input.externalMessageId)}&moderationStatus=${input.hidden ? 'heldForReview' : 'published'}`, token);
      return { kind: 'done' };
    } catch (error) {
      const c = classify(this.api, error).result;
      // An unclear answer (a network failure, a server error) is asked again by the job: setting a status twice changes nothing.
      return c;
    }
  }

  // The poll (plan section 4.5): the newest comment threads of the whole channel in one list (`commentThreads.list` with
  // `allThreadsRelatedToChannelId`, newest first [M]), a page at a time back to `input.since`, and the replies of a thread the answer holds only
  // part of. Every request is one unit [O] and `units` says how many were made, so the kernel counts them against the day's budget; a poll that
  // cannot finish within its pages says so (`complete` false) and the gap is shown. A replies-only change on an older thread is not seen by this
  // read (the list is ordered by the top-level comment's date [M]): the live check settles it.
  async history(input: ConversationHistoryInput): Promise<ConversationHistoryResult> {
    const token = this.api.token(input.secret);
    if (!token) return { kind: 'failed', retry: false, code: 'NO_TOKEN', units: 0 };
    if (!CHANNEL_ID.test(input.externalAccountId)) return { kind: 'failed', retry: false, code: 'BAD_ACCOUNT_ID', units: 0 };
    let units = 0;
    const failed = (error: unknown): ConversationHistoryResult => {
      const c = classify(this.api, error);
      const code = c.result.code;
      // A refused request still costs at least one unit [O].
      units += 1;
      if (c.quota) return { kind: 'failed', retry: false, code, units, quotaUntil: c.result.kind === 'rejected' && c.result.retryAt ? c.result.retryAt : this.api.quotaResetAt() };
      // A network or server failure and a burst limit are worth trying again later; a refused credential, scope or request is not until a person acts.
      const retry = c.result.kind === 'unknown' || (c.result.kind === 'rejected' && (c.result.error === 'rate_limited' || c.result.error === 'transient'));
      return { kind: 'failed', retry, code, units };
    };
    const sinceMs = input.since.getTime();
    const nowMs = (this.api.now ? this.api.now().getTime() : Date.now());
    const floorMs = nowMs - 7 * 86_400_000;
    const events: InboundConversationEvent[] = [];
    const incomplete: ThreadResource[] = [];
    const uncertain = (input.uncertainComments ?? []).filter((u) => COMMENT_ID.test(u.messageId)).slice(0, 50);
    const uncertainIds = new Set(uncertain.map((u) => u.messageId));
    const confirmedUncertainIds = new Set<string>();
    const hasUnconfirmed = (): boolean => uncertain.some((u) => !confirmedUncertainIds.has(u.messageId));
    let nextHeldPageToken: string | undefined = validPageToken(input.uncertainPages?.heldPageToken) ?? undefined;
    let nextPreferTargets = input.uncertainPages?.preferTargets === true;
    const nextTargets = new Map<string, string>();
    for (const [k, v] of Object.entries(input.uncertainPages?.targets ?? {})) {
      const tok = validPageToken(v);
      if (UNCERTAIN_TARGET_KEY.test(k) && tok) nextTargets.set(k, tok);
    }
    const deferredById = new Map<string, { id: string; videoId: string; sinceIso: string; sinceMs: number; pageToken?: string }>();
    for (const d of input.uncertainPages?.deferredThreads ?? []) {
      const ms = Date.parse(d.since);
      if (COMMENT_ID.test(d.id) && VIDEO_ID.test(d.videoId) && Number.isFinite(ms) && deferredById.size < MAX_DEFERRED_THREADS) {
        const pageToken = validPageToken(d.pageToken);
        deferredById.set(d.id, { id: d.id, videoId: d.videoId, sinceIso: new Date(ms).toISOString(), sinceMs: ms, ...(pageToken ? { pageToken } : {}) });
      }
    }
    const nextDeferred = new Map(deferredById);
    const uncheckableTargets = new Map<string, ConversationUncheckableTarget>();
    let lastCheckedMessageId: string | null = null;
    const targetOf = (u: { messageId: string; threadId: string; postId: string | null }): string | null => {
      if (u.threadId !== u.messageId && COMMENT_ID.test(u.threadId)) return `thread:${u.threadId}`;
      if (u.threadId === u.messageId && u.postId && VIDEO_ID.test(u.postId)) return `video:${u.postId}`;
      return null;
    };
    const pushConfirmed = (event: InboundConversationEvent | null, hiddenOnly: boolean) => {
      if (!event || event.hidden === undefined) return;
      if (uncertainIds.has(event.messageId)) confirmedUncertainIds.add(event.messageId);
      events.push(hiddenOnly ? { ...event, hiddenOnly: true } : event);
    };
    const uncertainStateOut = () => {
      if (uncertain.length > 0) {
        const unconfirmedTargets = new Set<string>();
        const presentTargets = new Set<string>();
        for (const u of uncertain) {
          const key = targetOf(u);
          if (!key) continue;
          presentTargets.add(key);
          if (!confirmedUncertainIds.has(u.messageId)) unconfirmedTargets.add(key);
        }
        for (const key of presentTargets) {
          if (!unconfirmedTargets.has(key)) nextTargets.delete(key);
        }
        if (!hasUnconfirmed()) {
          nextPreferTargets = false;
        }
      }
      const deferredOut = [...nextDeferred.values()].slice(0, MAX_DEFERRED_THREADS).map(({ id, videoId, sinceIso, pageToken }) => ({ id, videoId, since: sinceIso, ...(pageToken ? { pageToken } : {}) }));
      const pages: ConversationUncertainPageState = {
        ...(nextHeldPageToken ? { heldPageToken: nextHeldPageToken } : {}),
        ...(nextTargets.size > 0 ? { targets: Object.fromEntries([...nextTargets.entries()].slice(0, MAX_UNCERTAIN_PAGE_TARGETS)) } : {}),
        ...(nextPreferTargets ? { preferTargets: true } : {}),
        ...(deferredOut.length > 0 ? { deferredThreads: deferredOut } : {}),
      };
      const emitPages = uncertain.length > 0 || input.uncertainPages !== undefined || deferredOut.length > 0;
      return {
        // Keep the current 25-comment batch pinned until heldForReview drains all pages so no held comments are skipped across batches.
        ...(uncertain.length > 0 ? { uncertainCheckedUntil: nextHeldPageToken !== undefined ? null : lastCheckedMessageId } : {}),
        ...(emitPages ? { uncertainPages: pages } : {}),
        ...(uncheckableTargets.size > 0 ? { uncheckableTargets: [...uncheckableTargets.values()].slice(0, MAX_UNCERTAIN_PAGE_TARGETS) } : {}),
      };
    };
    const buildFailed = (retry: boolean, code: string, quotaUntil?: Date): ConversationHistoryResult => ({
      kind: 'failed',
      retry,
      code,
      units,
      ...(quotaUntil ? { quotaUntil } : {}),
      ...uncertainStateOut(),
    });
    const buildOk = (isComplete: boolean, quotaUntil?: Date): ConversationHistoryResult => {
      const byId = new Map<string, InboundConversationEvent>();
      for (const event of events) {
        const prev = byId.get(event.messageId);
        if (!prev) {
          byId.set(event.messageId, event);
        } else if (event.hidden !== undefined) {
          byId.set(event.messageId, { ...prev, hidden: event.hidden });
        }
      }
      const unique = [...byId.values()];
      return {
        kind: 'ok',
        events: sortEvents(unique),
        complete: isComplete,
        oldest: oldestMs !== null ? new Date(oldestMs).toISOString() : null,
        units,
        ...(quotaUntil ? { quotaUntil } : {}),
        ...uncertainStateOut(),
      };
    };
    const quotaUntilOf = (c: Classified): Date =>
      c.result.kind === 'rejected' && c.result.retryAt ? c.result.retryAt : this.api.quotaResetAt();

    let oldestMs: number | null = null;
    let complete = false;
    let pageToken: string | null = null;
    const mainPageThreadIds = new Set<string>();
    for (let page = 0; page < YOUTUBE_POLL_PAGES_MAX; page++) {
      const query: string = `part=snippet,replies&allThreadsRelatedToChannelId=${input.externalAccountId}&order=time&maxResults=100&textFormat=plainText${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      let answer: ListAnswer<ThreadResource> | null;
      try {
        answer = (await this.api.call<ListAnswer<ThreadResource>>('GET', `${API}/commentThreads?${query}`, token)).body;
        units += 1;
        // A 200 that is not JSON is an unreadable page, never an empty one: reading it as empty would record a complete read and move the cursor past
        // comments that were never seen.
        if (answer === null) return { kind: 'failed', retry: true, code: 'YOUTUBE_BAD_RESPONSE', units };
      } catch (error) {
        const c = classify(this.api, error);
        if (c.quota && events.length > 0) {
          units += 1;
          return buildOk(false, quotaUntilOf(c));
        }
        return failed(error);
      }
      let reachedSince = false;
      for (const thread of Array.isArray(answer?.items) ? answer.items : []) {
        const threadId = typeof thread?.id === 'string' ? thread.id : '';
        const videoId = typeof thread?.snippet?.videoId === 'string' ? thread.snippet.videoId : '';
        const top = eventOf(input.externalAccountId, threadId, videoId, thread?.snippet?.topLevelComment, nowMs);
        if (!COMMENT_ID.test(threadId) || !VIDEO_ID.test(videoId) || !top) continue;
        const topMs = Date.parse(top.at);
        if (oldestMs === null || topMs < oldestMs) oldestMs = topMs;
        const replies = Array.isArray(thread.replies?.comments) ? thread.replies.comments : [];
        // Newest first: a thread older than `since` ends the read (its replies are not looked at: they were stored by an earlier pass or are a gap),
        // except any uncertain comment visible on this already-fetched page still forwards its confirmed moderation state.
        if (topMs < sinceMs) {
          reachedSince = true;
          if (uncertainIds.has(top.messageId)) pushConfirmed(top, true);
          if (uncertainIds.size > 0) {
            for (const reply of replies) {
              const event = eventOf(input.externalAccountId, threadId, videoId, reply, nowMs);
              if (event && uncertainIds.has(event.messageId)) pushConfirmed(event, true);
            }
          }
          continue;
        }
        if (top.hidden !== undefined && uncertainIds.has(top.messageId)) confirmedUncertainIds.add(top.messageId);
        mainPageThreadIds.add(threadId);
        events.push(top);
        for (const reply of replies) {
          const event = eventOf(input.externalAccountId, threadId, videoId, reply, nowMs);
          if (!event) continue;
          if (Date.parse(event.at) >= sinceMs) {
            if (event.hidden !== undefined && uncertainIds.has(event.messageId)) confirmedUncertainIds.add(event.messageId);
            events.push(event);
          } else if (uncertainIds.has(event.messageId)) {
            pushConfirmed(event, true);
          }
        }
        const total = Number(thread.snippet?.totalReplyCount);
        if (Number.isFinite(total) && total > replies.length) incomplete.push(thread);
      }
      pageToken = validPageToken(answer?.nextPageToken);
      if (reachedSince || !pageToken) {
        complete = true;
        break;
      }
    }
    // A thread with more replies than the list holds (plus any previously deferred threads): read replies once each, using the
    // remaining unit budget of this poll (up to YOUTUBE_REPLY_REFRESH_MAX), reserving 1 unit when unconfirmed uncertain comments remain.
    // Any threads deferred beyond refreshCap are saved in deferredThreads so the next poll catches them up even past the 30-min overlap.
    const pollBudget = YOUTUBE_POLL_PAGES_MAX + YOUTUBE_REPLY_REFRESH_MAX;
    const refreshCap = Math.min(YOUTUBE_REPLY_REFRESH_MAX, Math.max(0, pollBudget - units - (hasUnconfirmed() ? 1 : 0)));
    type RefreshQueueItem = { threadId: string; videoId: string; replySinceMs: number; replySinceIso: string; fromDeferred: boolean; deferredOnly: boolean; pageToken?: string };
    const refreshQueue: RefreshQueueItem[] = [];
    const seenRefreshQueue = new Set<string>();
    const sinceIso = input.since.toISOString();
    for (const d of deferredById.values()) {
      seenRefreshQueue.add(d.id);
      const boundedMs = Math.max(floorMs, Math.min(sinceMs, d.sinceMs));
      refreshQueue.push({
        threadId: d.id,
        videoId: d.videoId,
        replySinceMs: boundedMs,
        replySinceIso: new Date(boundedMs).toISOString(),
        fromDeferred: true,
        deferredOnly: !mainPageThreadIds.has(d.id),
        ...(d.pageToken ? { pageToken: d.pageToken } : {}),
      });
    }
    for (const thread of incomplete) {
      const threadId = thread.id as string;
      const videoId = thread.snippet?.videoId as string;
      if (seenRefreshQueue.has(threadId)) continue;
      seenRefreshQueue.add(threadId);
      refreshQueue.push({ threadId, videoId, replySinceMs: sinceMs, replySinceIso: sinceIso, fromDeferred: false, deferredOnly: false });
    }
    const saveDeferred = (items: readonly RefreshQueueItem[]): void => {
      const existingDeferred = items.filter((item) => item.fromDeferred);
      const newOverflow = items.filter((item) => !item.fromDeferred);
      for (const item of [...existingDeferred, ...newOverflow]) {
        if (!nextDeferred.has(item.threadId) && nextDeferred.size < MAX_DEFERRED_THREADS) {
          nextDeferred.set(item.threadId, { id: item.threadId, videoId: item.videoId, sinceIso: item.replySinceIso, sinceMs: item.replySinceMs, ...(item.pageToken ? { pageToken: item.pageToken } : {}) });
        }
      }
    };
    const exhaustedRefreshThreads = new Set<string>();
    const nullBodyDeferred: RefreshQueueItem[] = [];
    let refreshBreakIdx: number | null = null;
    let refreshRotateBreak = false;
    const refreshCount = Math.min(refreshQueue.length, refreshCap);
    for (let idx = 0; idx < refreshCount; idx++) {
      const { threadId, videoId, replySinceMs, replySinceIso, deferredOnly, pageToken: continueFrom } = refreshQueue[idx]!;
      try {
        const answer = await this.api.call<ListAnswer<CommentResource>>('GET', `${API}/comments?part=snippet&parentId=${encodeURIComponent(threadId)}&maxResults=100&textFormat=plainText${continueFrom ? `&pageToken=${encodeURIComponent(continueFrom)}` : ''}`, token);
        units += 1;
        if (answer.body === null) {
          complete = false;
          nextDeferred.delete(threadId);
          nullBodyDeferred.push(refreshQueue[idx]!);
          continue;
        }
        nextDeferred.delete(threadId);
        // More replies than one page holds: what follows is not read in this poll (the cap on a poll's units), and the read says so. The thread stays in
        // the deferred queue with the page token (#3143), so the next poll continues from the page it stopped at, whatever its own `since` is: replies of
        // a thread past its first 100 are not lost once the thread falls behind the read cursor, and the read stays incomplete until the last page is read.
        const nextReplyPage = validPageToken(answer.body.nextPageToken);
        if (nextReplyPage) {
          complete = false;
          if (nextDeferred.size < MAX_DEFERRED_THREADS) {
            nextDeferred.set(threadId, { id: threadId, videoId, sinceIso: replySinceIso, sinceMs: replySinceMs, pageToken: nextReplyPage });
          }
          // A continuation did not read the thread from its first page, so the uncertain-comment check (which assumes page 1) is left to the poll that does.
          if (!continueFrom && !nextTargets.has(`thread:${threadId}`) && nextTargets.size < MAX_UNCERTAIN_PAGE_TARGETS && uncertain.some((u) => u.threadId === threadId && !confirmedUncertainIds.has(u.messageId))) {
            nextTargets.set(`thread:${threadId}`, nextReplyPage);
          }
        } else if (!continueFrom) {
          exhaustedRefreshThreads.add(threadId);
        }
        for (const reply of Array.isArray(answer.body?.items) ? answer.body.items : []) {
          const event = eventOf(input.externalAccountId, threadId, videoId, reply, nowMs);
          if (!event) continue;
          if (Date.parse(event.at) >= replySinceMs) {
            if (event.hidden !== undefined && uncertainIds.has(event.messageId)) confirmedUncertainIds.add(event.messageId);
            events.push(deferredOnly ? { ...event, existingOnly: true } : event);
          } else if (uncertainIds.has(event.messageId)) {
            pushConfirmed(event, true);
          }
        }
      } catch (error) {
        // The threads were read; only some replies are missing, and the next pass reads them again: the read stands, with a gap noted.
        const c = classify(this.api, error);
        units += 1;
        complete = false;
        if (c.quota) {
          saveDeferred([...refreshQueue.slice(idx, refreshCount), ...refreshQueue.slice(refreshCap), ...nullBodyDeferred]);
          const until = quotaUntilOf(c);
          return events.length > 0 ? buildOk(false, until) : buildFailed(false, c.result.code, until);
        }
        // Per-thread permanent refusal (404 gone, 403 commentsDisabled, 403 per-thread forbidden): drop this thread instead of blocking later threads.
        if (c.result.kind === 'rejected' && (c.result.error === 'bad_request' || c.result.code === 'YOUTUBE_FORBIDDEN')) {
          nextDeferred.delete(threadId);
          // A page token the platform no longer accepts (#3143) is not the thread's refusal: the thread is read again from its first page next poll
          // (what was stored is a duplicate and changes nothing), and if the refusal is the thread's own, that read drops it. A thread already at the
          // 7-day floor is dropped instead, so a token that is refused every time cannot hold a slot for ever.
          if (continueFrom && c.result.error === 'bad_request' && replySinceMs > floorMs && nextDeferred.size < MAX_DEFERRED_THREADS) {
            nextDeferred.set(threadId, { id: threadId, videoId, sinceIso: replySinceIso, sinceMs: replySinceMs });
          }
          continue;
        }
        // Connection-wide auth/scope rejection: stop immediately without wasting budget on runHeldPage / fetchTargetPage.
        if (c.result.code === 'YOUTUBE_TOKEN' || c.result.code === 'YOUTUBE_RECONNECT') {
          saveDeferred([...refreshQueue.slice(idx, refreshCount), ...refreshQueue.slice(refreshCap), ...nullBodyDeferred]);
          return events.length > 0 ? buildOk(false) : buildFailed(false, c.result.code);
        }
        // Account rate-limit: stop issuing further YouTube calls on this account for this pass, keeping queued peers ahead of new overflow.
        if (c.result.kind === 'rejected' && c.result.error === 'rate_limited') {
          nextDeferred.delete(threadId);
          saveDeferred([...refreshQueue.slice(idx + 1, refreshCount), ...refreshQueue.slice(refreshCap), refreshQueue[idx]!, ...nullBodyDeferred]);
          return events.length > 0 ? buildOk(false) : buildFailed(true, c.result.code);
        }
        // Transient/server error: move the failing thread behind queued peers and stop refreshing replies for this pass.
        nextDeferred.delete(threadId);
        refreshRotateBreak = true;
        refreshBreakIdx = idx;
        break;
      }
    }
    const remainingToDefer = [
      ...(refreshBreakIdx !== null
        ? (refreshRotateBreak
            ? [...refreshQueue.slice(refreshBreakIdx + 1, refreshCount), ...refreshQueue.slice(refreshCap), refreshQueue[refreshBreakIdx]!]
            : [...refreshQueue.slice(refreshBreakIdx, refreshCount), ...refreshQueue.slice(refreshCap)])
        : refreshQueue.slice(refreshCap)),
      ...nullBodyDeferred,
    ];
    saveDeferred(remainingToDefer);
    if (refreshQueue.length > refreshCap) complete = false;

    type PageCallResult = { quotaUntil?: Date; authErrorCode?: string; rateLimitCode?: string; retryError?: boolean };
    let heldRanThisPass = false;
    const runHeldPage = async (): Promise<PageCallResult> => {
      heldRanThisPass = true;
      const heldQuery = `part=snippet,replies&allThreadsRelatedToChannelId=${input.externalAccountId}&moderationStatus=heldForReview&order=time&maxResults=100&textFormat=plainText${nextHeldPageToken ? `&pageToken=${encodeURIComponent(nextHeldPageToken)}` : ''}`;
      try {
        const answer = await this.api.call<ListAnswer<ThreadResource>>('GET', `${API}/commentThreads?${heldQuery}`, token);
        units += 1;
        // HTTP 200 with non-JSON body: keep existing nextHeldPageToken rather than treating as end-of-list.
        if (answer.body === null) return { retryError: true };
        for (const thread of Array.isArray(answer.body.items) ? answer.body.items : []) {
          const threadId = typeof thread?.id === 'string' ? thread.id : '';
          const videoId = typeof thread?.snippet?.videoId === 'string' ? thread.snippet.videoId : '';
          const top = eventOf(input.externalAccountId, threadId, videoId, thread?.snippet?.topLevelComment, nowMs);
          if (!COMMENT_ID.test(threadId) || !VIDEO_ID.test(videoId) || !top) continue;
          if (uncertainIds.has(top.messageId)) pushConfirmed(top, true);
          for (const reply of Array.isArray(thread.replies?.comments) ? thread.replies.comments : []) {
            const rEvent = eventOf(input.externalAccountId, threadId, videoId, reply, nowMs);
            if (rEvent && uncertainIds.has(rEvent.messageId)) pushConfirmed(rEvent, true);
          }
        }
        nextHeldPageToken = validPageToken(answer.body.nextPageToken) ?? undefined;
      } catch (error) {
        const c = classify(this.api, error);
        units += 1;
        if (c.quota) return { quotaUntil: quotaUntilOf(c) };
        if (c.result.code === 'YOUTUBE_TOKEN' || c.result.code === 'YOUTUBE_RECONNECT') return { authErrorCode: c.result.code };
        if (c.result.kind === 'rejected' && c.result.error === 'rate_limited') return { rateLimitCode: c.result.code };
        if (!isRetryablePageError(c)) nextHeldPageToken = undefined;
        return { retryError: isRetryablePageError(c) };
      }
      return {};
    };

    const videoByThread = new Map<string, string>();
    for (const u of uncertain) {
      if (u.postId && VIDEO_ID.test(u.postId) && !videoByThread.has(u.threadId)) videoByThread.set(u.threadId, u.postId);
    }
    const fetchTargetPage = async (key: string): Promise<PageCallResult> => {
      const tok = nextTargets.get(key) ?? null;
      const tokSuffix = tok ? `&pageToken=${encodeURIComponent(tok)}` : '';
      try {
        let nextTok: string | null = null;
        if (key.startsWith('thread:')) {
          const threadId = key.slice('thread:'.length);
          const videoId = videoByThread.get(threadId) ?? '';
          const answer = await this.api.call<ListAnswer<CommentResource>>('GET', `${API}/comments?part=snippet&parentId=${encodeURIComponent(threadId)}&maxResults=100&textFormat=plainText${tokSuffix}`, token);
          units += 1;
          if (answer.body === null) return { retryError: true };
          nextTok = validPageToken(answer.body.nextPageToken);
          for (const reply of Array.isArray(answer.body.items) ? answer.body.items : []) {
            const event = eventOf(input.externalAccountId, threadId, videoId, reply, nowMs);
            if (event && event.hidden !== undefined) {
              const { postId: _unusedPost, ...rest } = event;
              pushConfirmed({ ...rest, ...(videoId !== '' ? { postId: videoId } : {}) }, true);
            }
          }
        } else if (key.startsWith('video:')) {
          const postId = key.slice('video:'.length);
          const vidQuery = `part=snippet&videoId=${encodeURIComponent(postId)}&moderationStatus=published&order=time&maxResults=100&textFormat=plainText${tokSuffix}`;
          const answer = await this.api.call<ListAnswer<ThreadResource>>('GET', `${API}/commentThreads?${vidQuery}`, token);
          units += 1;
          if (answer.body === null) return { retryError: true };
          nextTok = validPageToken(answer.body.nextPageToken);
          for (const thread of Array.isArray(answer.body.items) ? answer.body.items : []) {
            const threadId = typeof thread?.id === 'string' ? thread.id : '';
            const videoId = typeof thread?.snippet?.videoId === 'string' ? thread.snippet.videoId : postId;
            const top = eventOf(input.externalAccountId, threadId, videoId, thread?.snippet?.topLevelComment, nowMs);
            if (top && top.hidden !== undefined) pushConfirmed(top, true);
          }
        }
        const hadTarget = nextTargets.has(key);
        nextTargets.delete(key);
        // Never evict an active tracked target when at MAX_UNCERTAIN_PAGE_TARGETS: let existing multi-page targets drain first.
        if (nextTok && (hadTarget || nextTargets.size < MAX_UNCERTAIN_PAGE_TARGETS) && uncertain.some((u) => targetOf(u) === key && !confirmedUncertainIds.has(u.messageId))) {
          nextTargets.set(key, nextTok);
        }
      } catch (error) {
        const c = classify(this.api, error);
        units += 1;
        if (c.quota) return { quotaUntil: quotaUntilOf(c) };
        if (c.result.code === 'YOUTUBE_TOKEN' || c.result.code === 'YOUTUBE_RECONNECT') return { authErrorCode: c.result.code };
        if (c.result.kind === 'rejected' && c.result.error === 'rate_limited') return { rateLimitCode: c.result.code };
        if (!isRetryablePageError(c)) {
          nextTargets.delete(key);
          const isPermanentLoss =
            c.result.kind === 'rejected' &&
            (c.result.code === 'YOUTUBE_COMMENT_GONE' || (tok === null && c.result.code === 'YOUTUBE_BAD_REQUEST'));
          const isTempDisabled =
            c.result.kind === 'rejected' &&
            (c.result.code === 'YOUTUBE_COMMENTS_OFF' || c.result.code === 'YOUTUBE_FORBIDDEN');
          if (isPermanentLoss || isTempDisabled) {
            const matchedIds = uncertain.filter((u) => targetOf(u) === key && !confirmedUncertainIds.has(u.messageId)).map((u) => u.messageId);
            if (matchedIds.length > 0) {
              uncheckableTargets.set(key, { target: key, messageIds: matchedIds, permanent: isPermanentLoss });
              for (const id of matchedIds) confirmedUncertainIds.add(id);
            }
          }
        }
        return { retryError: isRetryablePageError(c) };
      }
      return {};
    };

    // Check heldForReview threads only if unconfirmed uncertain comments remain (alternating with targeted video/thread lookups
    // when only 1 unit remains in pollBudget so neither lookup starves on busy channels), then run 1 round-robin page per unique target.
    if (uncertain.length > 0) {
      let heldRetryBlocked = false;
      const retryBlockedTargets = new Set<string>();
      const handlePageError = (status: PageCallResult): ConversationHistoryResult | null => {
        if (status.quotaUntil) {
          return events.length > 0 || complete ? buildOk(complete, status.quotaUntil) : buildFailed(false, 'YOUTUBE_QUOTA', status.quotaUntil);
        }
        if (status.authErrorCode) {
          return events.length > 0 || complete ? buildOk(complete) : buildFailed(false, status.authErrorCode);
        }
        if (status.rateLimitCode) {
          return events.length > 0 || complete ? buildOk(complete) : buildFailed(true, status.rateLimitCode);
        }
        return null;
      };
      const hasTargetedWork = (): boolean =>
        uncertain.some((u) => {
          if (confirmedUncertainIds.has(u.messageId)) return false;
          const k = targetOf(u);
          return k !== null && !(k.startsWith('thread:') && exhaustedRefreshThreads.has(u.threadId));
        });
      const onlyOneUnitLeft = units + 1 === pollBudget;
      const deferHeldForTargets = onlyOneUnitLeft && nextPreferTargets && hasTargetedWork();
      if (hasUnconfirmed() && units < pollBudget && !deferHeldForTargets) {
        const heldRes = await runHeldPage();
        const err = handlePageError(heldRes);
        if (err) return err;
        if (heldRes.retryError) heldRetryBlocked = true;
      }

      const checkedTargetsThisPass = new Set<string>();
      let starvedByBudget = false;
      for (const u of uncertain) {
        if (confirmedUncertainIds.has(u.messageId)) {
          lastCheckedMessageId = u.messageId;
          continue;
        }
        const key = targetOf(u);
        if (!key) {
          lastCheckedMessageId = u.messageId;
          continue;
        }
        if (key.startsWith('thread:') && exhaustedRefreshThreads.has(u.threadId)) {
          lastCheckedMessageId = u.messageId;
          continue;
        }
        if (checkedTargetsThisPass.has(key)) {
          lastCheckedMessageId = u.messageId;
          continue;
        }
        if (units >= pollBudget) {
          starvedByBudget = true;
          break;
        }
        const res = await fetchTargetPage(key);
        const err = handlePageError(res);
        if (err) return err;
        if (res.retryError) retryBlockedTargets.add(key);
        checkedTargetsThisPass.add(key);
        lastCheckedMessageId = u.messageId;
      }
      if (checkedTargetsThisPass.size > 0) {
        nextPreferTargets = false;
      } else if (starvedByBudget && heldRanThisPass) {
        nextPreferTargets = true;
      }

      // Spend any remaining poll budget continuing unfinished paginated lookups without spinning on targets that just hit a retryable error.
      while (hasUnconfirmed() && units < pollBudget) {
        let progressed = false;
        if (!heldRanThisPass && !heldRetryBlocked && hasUnconfirmed() && units < pollBudget) {
          const heldRes = await runHeldPage();
          const err = handlePageError(heldRes);
          if (err) return err;
          if (heldRes.retryError) heldRetryBlocked = true;
          else progressed = true;
        }
        const activeTargetKeys = [...nextTargets.keys()].filter(
          (key) => !retryBlockedTargets.has(key) && uncertain.some((u) => targetOf(u) === key && !confirmedUncertainIds.has(u.messageId)),
        );
        for (const key of activeTargetKeys) {
          if (units >= pollBudget || !hasUnconfirmed()) break;
          const res = await fetchTargetPage(key);
          const err = handlePageError(res);
          if (err) return err;
          if (res.retryError) retryBlockedTargets.add(key);
          else progressed = true;
        }
        if (nextHeldPageToken && !heldRetryBlocked && hasUnconfirmed() && units < pollBudget) {
          const heldRes = await runHeldPage();
          const err = handlePageError(heldRes);
          if (err) return err;
          if (heldRes.retryError) heldRetryBlocked = true;
          else progressed = true;
        }
        if (!progressed) break;
      }
    }

    return buildOk(complete);
  }
}
