// SPDX-License-Identifier: AGPL-3.0-only
// Google Business Profile (Google Maps) reviews in the conversation core (issue #6827, plan docs/plan/conversations-channels.md section 4.7).
// Google Business Profile has no push webhook for reviews, so this adapter polls (`history`) and answers (`reply`) through My Business API v4
// (`https://mybusiness.googleapis.com/v4/{account}/{location}/reviews`), reusing the `business.manage` OAuth grant and sealed tokens of
// `google-business.ts`. Polling is bounded per location (at most GOOGLE_BUSINESS_REVIEW_PAGES_MAX pages of 50 reviews per pass, adaptive
// interval and 429 backoff in the kernel). Review text and reviewer display names are tainted external data.
import type {
  ConversationAdapter,
  ConversationCallResult,
  ConversationHistoryInput,
  ConversationHistoryResult,
  ConversationReplyInput,
  InboundConversationEvent,
} from './conversation.ts';

// Google Business Profile review reply limit (4,096 characters).
export const GOOGLE_BUSINESS_REPLY_MAX = 4_096;
// The scope reading and replying to reviews needs: the same `business.manage` grant the post adapter already uses.
export const GOOGLE_BUSINESS_REVIEW_SCOPE_ID = 'https://www.googleapis.com/auth/business.manage';
// Bounded polling per location: at most 3 pages of 50 reviews (150 reviews) per poll pass.
export const GOOGLE_BUSINESS_REVIEW_PAGES_MAX = 3;
export const GOOGLE_BUSINESS_REVIEW_PAGE_SIZE = 50;
const RATE_LIMIT_BACKOFF_MS = 60 * 60_000;
const REPLY_RATE_LIMIT_RETRY_MS = 60_000;
const API = 'https://mybusiness.googleapis.com/v4';
const LOCATION = /^accounts\/\d{1,32}\/locations\/\d{1,32}$/;
// Bounded to 193 chars so `review:${reviewId}` fits `zConversationEvent.contact.id.max(200)` and DB CHECK (length <= 200).
const REVIEW_NAME = /^accounts\/\d{1,32}\/locations\/\d{1,32}\/reviews\/([A-Za-z0-9_-]{1,193})$/;
const REVIEW_ID = /^[A-Za-z0-9_-]{1,193}$/;
const PAGE_TOKEN_MAX = 500;
const NAME_MAX = 200;
const TEXT_MAX = 20_000;
const NO_TEXT = '[Khách để lại đánh giá không có chữ]';

const STAR_RATING_VALUE: Readonly<Record<string, number>> = {
  ONE: 1,
  TWO: 2,
  THREE: 3,
  FOUR: 4,
  FIVE: 5,
};

// What the adapter needs of the Google Business client, so this file does not import google-business.ts directly.
export interface GoogleBusinessConversationApi {
  call<T>(method: 'GET' | 'PUT', url: string, token: string, json?: unknown): Promise<T>;
  refusal(error: unknown): { status: number; reason: string | undefined } | null;
  token(secret: string): string | null;
  now?: (() => Date) | undefined;
}

interface RawReviewer {
  displayName?: unknown;
  isAnonymous?: unknown;
}

interface RawReviewReply {
  comment?: unknown;
  updateTime?: unknown;
}

interface RawReview {
  name?: unknown;
  reviewId?: unknown;
  reviewer?: RawReviewer | null;
  starRating?: unknown;
  comment?: unknown;
  createTime?: unknown;
  updateTime?: unknown;
  reviewReply?: RawReviewReply | null;
}

interface RawReviewList {
  reviews?: RawReview[];
  nextPageToken?: unknown;
}

// Strips NULs, trims, and bounds to JS UTF-16 `.length <= max` without splitting a surrogate pair,
// matching `zConversationEvent` `.max()` and PostgreSQL `length()` checks.
function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replaceAll('\u0000', '').trim();
  if (!stripped) return '';
  if (stripped.length <= max) return stripped;
  let out = '';
  for (const cp of stripped) {
    if (out.length + cp.length > max) break;
    out += cp;
  }
  return out.trim();
}

function parseIso(raw: unknown): { iso: string; ms: number } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

function formatReviewText(starRating: unknown, comment: unknown): string {
  const stars = typeof starRating === 'string' && Object.hasOwn(STAR_RATING_VALUE, starRating) ? STAR_RATING_VALUE[starRating] : undefined;
  const body = cleanText(comment, TEXT_MAX - 16);
  if (stars !== undefined && body) return `[${stars}/5 sao] ${body}`;
  if (stars !== undefined) return `[${stars}/5 sao]`;
  return body || NO_TEXT;
}

function reviewIdOf(location: string, raw: RawReview): { name: string; reviewId: string } | null {
  if (typeof raw.name === 'string') {
    const m = REVIEW_NAME.exec(raw.name);
    if (m && raw.name.startsWith(`${location}/reviews/`)) {
      return { name: raw.name, reviewId: m[1] as string };
    }
    return null;
  }
  if (typeof raw.reviewId === 'string' && REVIEW_ID.test(raw.reviewId)) {
    return { name: `${location}/reviews/${raw.reviewId}`, reviewId: raw.reviewId };
  }
  return null;
}

function classifyHistoryError(api: GoogleBusinessConversationApi, error: unknown, nowMs: number): { retry: boolean; code: string; quotaUntil?: Date } {
  const refusal = api.refusal(error);
  if (!refusal) return { retry: true, code: 'NETWORK' };
  const { status, reason } = refusal;
  const code = reason ?? `HTTP_${status}`;
  if (status === 401) return { retry: false, code };
  if (status === 403) {
    if (/quota|rate_?limit|resource_exhausted/i.test(reason ?? '')) {
      return { retry: true, code, quotaUntil: new Date(nowMs + RATE_LIMIT_BACKOFF_MS) };
    }
    return { retry: false, code };
  }
  if (status === 429) return { retry: true, code, quotaUntil: new Date(nowMs + RATE_LIMIT_BACKOFF_MS) };
  if (status >= 500 || status < 400) return { retry: true, code };
  return { retry: false, code };
}

function classifyReplyError(api: GoogleBusinessConversationApi, error: unknown, nowMs: number): ConversationCallResult {
  const refusal = api.refusal(error);
  if (!refusal) return { kind: 'unknown', code: 'NETWORK' };
  const { status, reason } = refusal;
  const code = reason ?? `HTTP_${status}`;
  if (status >= 500 || status < 400) return { kind: 'unknown', code };
  if (status === 401) return { kind: 'rejected', error: 'token_expired', code };
  if (status === 429) return { kind: 'rejected', error: 'rate_limited', code, retryAt: new Date(nowMs + REPLY_RATE_LIMIT_RETRY_MS) };
  if (status === 403) {
    if (/quota|rate_?limit|resource_exhausted/i.test(reason ?? '')) {
      return { kind: 'rejected', error: 'rate_limited', code, retryAt: new Date(nowMs + REPLY_RATE_LIMIT_RETRY_MS) };
    }
    return { kind: 'rejected', error: 'permission', code };
  }
  if (status === 404) return { kind: 'rejected', error: 'bad_request', code: 'REVIEW_NOT_FOUND' };
  return { kind: 'rejected', error: 'bad_request', code };
}

export class GoogleBusinessConversations implements ConversationAdapter {
  readonly provider = 'google_business' as const;
  private readonly api: GoogleBusinessConversationApi;

  constructor(api: GoogleBusinessConversationApi) {
    this.api = api;
  }

  async history(input: ConversationHistoryInput): Promise<ConversationHistoryResult> {
    const token = this.api.token(input.secret);
    if (!token) return { kind: 'failed', retry: false, code: 'NO_ACCESS_TOKEN', units: 0 };
    if (!LOCATION.test(input.externalAccountId)) return { kind: 'failed', retry: false, code: 'BAD_LOCATION', units: 0 };
    if (input.scopes && !input.scopes.includes(GOOGLE_BUSINESS_REVIEW_SCOPE_ID)) {
      return { kind: 'failed', retry: false, code: 'MISSING_SCOPE', units: 0 };
    }

    const nowMs = (this.api.now ? this.api.now() : new Date()).getTime();
    const sinceMs = input.since.getTime();
    const maxReviews = Math.max(1, input.maxChats);
    const events: InboundConversationEvent[] = [];
    let reviewsSeen = 0;
    let units = 0;
    let complete = false;
    let oldestMs: number | null = null;
    let pageToken: string | null = null;
    const seenTokens = new Set<string>();

    for (let page = 0; page < GOOGLE_BUSINESS_REVIEW_PAGES_MAX; page++) {
      const query = new URLSearchParams({
        pageSize: String(GOOGLE_BUSINESS_REVIEW_PAGE_SIZE),
        orderBy: 'updateTime desc',
      });
      if (pageToken) query.set('pageToken', pageToken);

      let list: RawReviewList;
      units += 1;
      try {
        list = await this.api.call<RawReviewList>('GET', `${API}/${input.externalAccountId}/reviews?${query.toString()}`, token);
      } catch (error) {
        const classified = classifyHistoryError(this.api, error, nowMs);
        if (events.length > 0) {
          return {
            kind: 'ok',
            events,
            complete: false,
            oldest: oldestMs !== null ? new Date(oldestMs).toISOString() : null,
            units,
            ...(classified.quotaUntil ? { quotaUntil: classified.quotaUntil } : {}),
          };
        }
        return {
          kind: 'failed',
          retry: classified.retry,
          code: classified.code,
          units,
          ...(classified.quotaUntil ? { quotaUntil: classified.quotaUntil } : {}),
        };
      }

      const reviews = Array.isArray(list.reviews) ? list.reviews : [];
      let reachedCutoff = false;
      for (const raw of reviews) {
        if (reviewsSeen >= maxReviews) break;
        const id = reviewIdOf(input.externalAccountId, raw);
        if (!id) continue;

        const created = parseIso(raw.createTime);
        const updated = parseIso(raw.updateTime);
        const reviewTime = created ?? updated;
        const latestTime = updated ?? created;
        if (!reviewTime || !latestTime) continue;

        if (latestTime.ms < sinceMs) {
          reachedCutoff = true;
          break;
        }

        reviewsSeen += 1;
        if (oldestMs === null || reviewTime.ms < oldestMs) oldestMs = reviewTime.ms;

        const isAnonymous = raw.reviewer?.isAnonymous === true;
        const displayName = isAnonymous ? '' : cleanText(raw.reviewer?.displayName, NAME_MAX);
        const contact = { id: `review:${id.reviewId}`, ...(displayName ? { name: displayName } : {}) };
        const edited = Boolean(created && updated && updated.ms > created.ms);

        events.push({
          kind: 'comment_thread',
          threadId: id.name,
          messageId: `review:${id.reviewId}`,
          direction: 'in',
          contact,
          text: formatReviewText(raw.starRating, raw.comment),
          at: reviewTime.iso,
          ...(edited ? { edited: true } : {}),
        });

        const replyComment = cleanText(raw.reviewReply?.comment, TEXT_MAX);
        if (replyComment) {
          const replyTime = parseIso(raw.reviewReply?.updateTime) ?? latestTime;
          events.push({
            kind: 'comment_thread',
            threadId: id.name,
            messageId: `reply:${id.reviewId}`,
            direction: 'out',
            contact,
            text: replyComment,
            at: replyTime.iso,
            edited: true,
          });
        }
      }

      if (reachedCutoff) {
        complete = true;
        break;
      }
      if (reviewsSeen >= maxReviews) {
        complete = false;
        break;
      }
      const nextToken =
        typeof list.nextPageToken === 'string' && list.nextPageToken.length > 0 && list.nextPageToken.length <= PAGE_TOKEN_MAX
          ? list.nextPageToken
          : null;
      if (!nextToken || seenTokens.has(nextToken)) {
        complete = true;
        break;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return {
      kind: 'ok',
      events,
      complete,
      oldest: oldestMs !== null ? new Date(oldestMs).toISOString() : null,
      units,
    };
  }

  async reply(input: ConversationReplyInput): Promise<ConversationCallResult> {
    const nowMs = (this.api.now ? this.api.now() : new Date()).getTime();
    const token = this.api.token(input.secret);
    if (!token) return { kind: 'rejected', error: 'token_expired', code: 'NO_ACCESS_TOKEN' };
    if (!LOCATION.test(input.externalAccountId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_LOCATION' };
    if (input.kind !== 'comment_thread') return { kind: 'rejected', error: 'bad_request', code: 'UNSUPPORTED_KIND' };
    const match = REVIEW_NAME.exec(input.threadId);
    if (!match || !input.threadId.startsWith(`${input.externalAccountId}/reviews/`)) {
      return { kind: 'rejected', error: 'bad_request', code: 'BAD_REVIEW_ID' };
    }
    const reviewId = match[1] as string;
    const comment = input.text.replaceAll('\u0000', '').trim();
    if (!comment) return { kind: 'rejected', error: 'bad_request', code: 'EMPTY' };
    if ([...comment].length > GOOGLE_BUSINESS_REPLY_MAX) {
      return { kind: 'rejected', error: 'bad_request', code: 'TEXT_TOO_LONG' };
    }

    try {
      await this.api.call<{ comment?: unknown; updateTime?: unknown }>(
        'PUT',
        `${API}/${input.threadId}/reply`,
        token,
        { comment },
      );
      return { kind: 'accepted', externalId: `reply:${reviewId}` };
    } catch (error) {
      return classifyReplyError(this.api, error, nowMs);
    }
  }
}
