// SPDX-License-Identifier: AGPL-3.0-only
// Adapter wrappers for Social publishers and conversation adapters backed by an external OAuth hub (#9255).
// Resolves sealed OAuthHubRef pointers on demand into transient in-memory secrets while passing direct OAuth
// credentials untouched (when a direct adapter is configured) or failing closed otherwise.
import type {
  CommentResult,
  EditResult,
  LateIdResult,
  MetricsResult,
  AccountMetricsResult,
  PublishErrorKind,
  PublishResult,
  Publisher,
  RecentPostsResult,
  ReconcileResult,
  RemoveResult,
} from './index.ts';
import type {
  ConversationAdapter,
  ConversationCallResult,
  ConversationHideResult,
  ConversationHistoryResult,
  ConversationLeadResult,
  ConversationMediaResult,
  ConversationProfileResult,
} from './conversation.ts';
import { discoverInstagramAccounts } from './instagram.ts';
import { Graph, META_DEFAULT_GRAPH_VERSION, resolveMetaPageAccessToken } from './meta.ts';
import { ConnectorError, type Fetch } from './oauth.ts';
import {
  OAuthHubError,
  oauthHubSlugOf,
  parseOAuthHubRef,
  readOAuthHubError,
  type OAuthHubClient,
  type OAuthHubCredential,
  type OAuthHubErrorKind,
  type OAuthHubSocialProviderId,
} from './oauth-hub.ts';
import type { ChannelOptionsResult } from './options.ts';
import type { ZaloBroadcastSendResult, ZaloZnsSendResult } from './zalo.ts';

const NUMERIC_ID = /^\d{1,32}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export interface OAuthHubAdapterOptions {
  graphVersion?: string | undefined;
  fetch?: Fetch | undefined;
}

type SecretResolution =
  | { readonly ok: true; readonly isHub: true; readonly secret: string }
  | { readonly ok: true; readonly isHub: false }
  | { readonly ok: false; readonly kind: OAuthHubErrorKind; readonly code: string; readonly retryAt?: Date | undefined };

type SecretFailure = Extract<SecretResolution, { ok: false }>;
type SecretResolver = (secret: string, signal?: AbortSignal) => Promise<SecretResolution>;

function classifyFailure(error: unknown): SecretFailure {
  const parsed = readOAuthHubError(error);
  if (parsed) {
    const code = parsed.code && SAFE_CODE.test(parsed.code) ? parsed.code : parsed.kind.toUpperCase();
    return {
      ok: false,
      kind: parsed.kind,
      code,
      ...(parsed.retryAt ? { retryAt: parsed.retryAt } : {}),
    };
  }
  return { ok: false, kind: 'transient', code: 'HUB_ERROR' };
}

function findInstagramPageMeta(accounts: unknown, externalAccountId: string): { pageId?: string; pageAccessToken?: string } {
  if (!Array.isArray(accounts)) return {};
  for (const item of accounts) {
    if (!isRecord(item)) continue;
    const ig = isRecord(item.instagram_business_account) ? item.instagram_business_account : null;
    const igId = typeof ig?.id === 'string' ? ig.id.trim() : typeof item.id === 'string' ? item.id.trim() : typeof item.externalAccountId === 'string' ? item.externalAccountId.trim() : typeof item.external_account_id === 'string' ? item.external_account_id.trim() : '';
    if (igId !== externalAccountId) continue;
    const pageIdRaw = ig ? item.id : (item.pageId ?? item.page_id);
    const pageId = typeof pageIdRaw === 'string' && NUMERIC_ID.test(pageIdRaw.trim()) ? pageIdRaw.trim() : undefined;
    const pageAccessToken = typeof item.access_token === 'string' && item.access_token ? item.access_token : undefined;
    return { ...(pageId ? { pageId } : {}), ...(pageAccessToken ? { pageAccessToken } : {}) };
  }
  return {};
}

type HubCredentialFetch =
  | { readonly done: true; readonly resolution: SecretResolution }
  | { readonly done: false; readonly externalAccountId: string; readonly credential: OAuthHubCredential };

async function fetchHubCredentialForRef(
  provider: OAuthHubSocialProviderId,
  rawSecret: string,
  client: OAuthHubClient,
  allowDirect: boolean,
  signal?: AbortSignal,
): Promise<HubCredentialFetch> {
  let ref: ReturnType<typeof parseOAuthHubRef>;
  try {
    ref = parseOAuthHubRef(rawSecret);
  } catch (error) {
    return { done: true, resolution: classifyFailure(error) };
  }
  if (ref === null) {
    return {
      done: true,
      resolution: allowDirect ? { ok: true, isHub: false } : { ok: false, kind: 'token_expired', code: 'NO_HUB_REF' },
    };
  }
  if (ref.hubSlug !== oauthHubSlugOf(provider)) {
    return { done: true, resolution: { ok: false, kind: 'permission', code: 'PROVIDER_MISMATCH' } };
  }
  try {
    const credential = await client.resolveCredential(ref.hubSlug, ref.hubConnectionId, signal);
    return { done: false, externalAccountId: ref.externalAccountId, credential };
  } catch (error) {
    return { done: true, resolution: classifyFailure(error) };
  }
}

// Resolves a hub pointer into an access-token-only transient secret (never copies any field from the parsed ref).
async function resolveBearerTokenSecret(
  provider: OAuthHubSocialProviderId,
  rawSecret: string,
  client: OAuthHubClient,
  allowDirect: boolean,
  signal?: AbortSignal,
): Promise<SecretResolution> {
  const fetched = await fetchHubCredentialForRef(provider, rawSecret, client, allowDirect, signal);
  if (fetched.done) return fetched.resolution;
  return { ok: true, isHub: true, secret: JSON.stringify({ accessToken: fetched.credential.access_token }) };
}

async function resolveFacebookPageSecret(
  rawSecret: string,
  client: OAuthHubClient,
  graph: Graph,
  allowDirect: boolean,
  signal?: AbortSignal,
): Promise<SecretResolution> {
  const fetched = await fetchHubCredentialForRef('facebook_page', rawSecret, client, allowDirect, signal);
  if (fetched.done) return fetched.resolution;
  try {
    const pageToken = await resolveMetaPageAccessToken(
      graph,
      fetched.externalAccountId,
      fetched.credential.access_token,
      fetched.credential.metadata,
    );
    return { ok: true, isHub: true, secret: JSON.stringify({ accessToken: pageToken }) };
  } catch (error) {
    return classifyFailure(error);
  }
}

// Resolves Instagram's transient `{ accessToken, pageId }` purely from hub metadata and live Graph discovery (never copies ref fields).
async function resolveInstagramSecret(
  rawSecret: string,
  client: OAuthHubClient,
  graph: Graph,
  allowDirect: boolean,
  signal?: AbortSignal,
): Promise<SecretResolution> {
  const fetched = await fetchHubCredentialForRef('instagram', rawSecret, client, allowDirect, signal);
  if (fetched.done) return fetched.resolution;
  const { credential: cred, externalAccountId } = fetched;
  try {
    const metaMatch = findInstagramPageMeta(cred.metadata.accounts, externalAccountId);
    const credPageCandidates = [cred.metadata.pageId, cred.metadata.page_id];
    const credPageId = credPageCandidates.find(
      (candidate): candidate is string => typeof candidate === 'string' && NUMERIC_ID.test(candidate.trim()),
    )?.trim();
    let pageId: string | undefined = metaMatch.pageId ?? credPageId;
    let pageAccessToken: string | undefined = metaMatch.pageAccessToken;
    const isPageToken = cred.metadata.token_type === 'page' || cred.metadata.is_page_token === true;
    if (!pageId && !isPageToken) {
      try {
        const discovered = await discoverInstagramAccounts(graph, cred.access_token);
        const matched = discovered.find((d) => d.id === externalAccountId);
        if (matched) {
          pageId = matched.pageId;
          pageAccessToken = matched.pageAccessToken;
        }
      } catch (error) {
        if (error instanceof ConnectorError) {
          const code = error.code;
          if (code && ['401', '102', '190', '463', '467'].includes(code)) {
            throw new OAuthHubError('token_expired', code);
          }
          if (error.kind === 'denied') throw new OAuthHubError('permission', code ?? '403');
        }
        throw new OAuthHubError('transient', 'META_DISCOVER_FAILED');
      }
    }
    let token: string;
    if (pageAccessToken) {
      token = pageAccessToken;
    } else if (isPageToken) {
      token = cred.access_token;
    } else if (pageId) {
      token = await resolveMetaPageAccessToken(graph, pageId, cred.access_token, cred.metadata);
    } else {
      throw new OAuthHubError('permission', 'NO_PAGE_TOKEN');
    }
    return { ok: true, isHub: true, secret: JSON.stringify({ accessToken: token, pageId: pageId ?? '' }) };
  } catch (error) {
    return classifyFailure(error);
  }
}

function makeSecretResolver(
  provider: OAuthHubSocialProviderId,
  client: OAuthHubClient,
  graph: Graph,
  allowDirect: boolean,
): SecretResolver {
  if (provider === 'facebook_page') {
    return (rawSecret, signal) => resolveFacebookPageSecret(rawSecret, client, graph, allowDirect, signal);
  }
  if (provider === 'instagram') {
    return (rawSecret, signal) => resolveInstagramSecret(rawSecret, client, graph, allowDirect, signal);
  }
  return (rawSecret, signal) => resolveBearerTokenSecret(provider, rawSecret, client, allowDirect, signal);
}

async function dispatchSecret<TInput extends { secret: string }, TResult>(
  resolve: SecretResolver,
  input: TInput,
  signal: AbortSignal | undefined,
  // The methods alone decide TResult: a fallback is one member of the result union, and typescript@next would otherwise
  // infer that member as the whole type (#2872).
  onFailure: (failure: SecretFailure) => NoInfer<TResult>,
  directMethod: ((input: TInput) => Promise<TResult>) | undefined,
  hubMethod: ((input: TInput) => Promise<TResult>) | undefined,
  onUnsupported: () => NoInfer<TResult>,
): Promise<TResult> {
  const res = await resolve(input.secret, signal);
  if (!res.ok) return onFailure(res);
  if (!res.isHub) return directMethod ? directMethod(input) : onUnsupported();
  return hubMethod ? hubMethod({ ...input, secret: res.secret }) : onUnsupported();
}

function rejectedPublishKind(kind: OAuthHubErrorKind): Exclude<PublishErrorKind, 'unknown'> {
  return kind === 'unknown' ? 'transient' : kind;
}

function rejectedPublishResult(failure: SecretFailure): PublishResult {
  return {
    kind: 'rejected',
    error: rejectedPublishKind(failure.kind),
    code: failure.code,
    ...(failure.retryAt ? { retryAt: failure.retryAt } : {}),
  };
}

function rejectedCommentResult(failure: SecretFailure): CommentResult {
  return {
    kind: 'rejected',
    error: rejectedPublishKind(failure.kind),
    code: failure.code,
  };
}

function rejectedRemoveResult(failure: SecretFailure): RemoveResult {
  return {
    kind: 'rejected',
    error: rejectedPublishKind(failure.kind),
    code: failure.code,
  };
}

function rejectedEditResult(failure: SecretFailure): EditResult {
  return {
    kind: 'rejected',
    error: rejectedPublishKind(failure.kind),
    code: failure.code,
  };
}

function conversationErrorKind(kind: OAuthHubErrorKind): 'token_expired' | 'permission' | 'bad_request' | 'rate_limited' | 'transient' {
  return kind === 'unknown' ? 'transient' : kind;
}

function isRetryableFailure(kind: OAuthHubErrorKind): boolean {
  return kind === 'rate_limited' || kind === 'transient' || kind === 'unknown';
}

function wrapConversationWithGraph(
  direct: ConversationAdapter | null | undefined,
  hubTarget: ConversationAdapter,
  client: OAuthHubClient,
  provider: OAuthHubSocialProviderId,
  graph: Graph,
): ConversationAdapter {
  const resolve = makeSecretResolver(provider, client, graph, direct !== null && direct !== undefined);

  const hasHide = typeof direct?.hide === 'function' || typeof hubTarget.hide === 'function';
  const hasProfile = typeof direct?.profile === 'function' || typeof hubTarget.profile === 'function';
  const hasHistory = typeof direct?.history === 'function' || typeof hubTarget.history === 'function';
  const hasMedia = typeof direct?.media === 'function' || typeof hubTarget.media === 'function';
  const hasFetchLead = typeof direct?.fetchLead === 'function' || typeof hubTarget.fetchLead === 'function';

  const conversationFailure = (res: SecretFailure): Extract<ConversationCallResult, { kind: 'rejected' }> => ({
    kind: 'rejected',
    error: conversationErrorKind(res.kind),
    code: res.code,
    ...(res.retryAt ? { retryAt: res.retryAt } : {}),
  });

  return {
    provider: (direct ?? hubTarget).provider,
    reply: (input): Promise<ConversationCallResult> =>
      dispatchSecret(
        resolve,
        input,
        undefined,
        conversationFailure,
        direct ? (i) => direct.reply(i) : undefined,
        (i) => hubTarget.reply(i),
        () => ({ kind: 'rejected', error: 'bad_request', code: 'REPLY_UNSUPPORTED' }),
      ),
    ...(hasHide
      ? {
          hide: (input): Promise<ConversationHideResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              conversationFailure,
              direct?.hide ? (i) => direct.hide!(i) : undefined,
              hubTarget.hide ? (i) => hubTarget.hide!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'HIDE_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasProfile
      ? {
          profile: (input): Promise<ConversationProfileResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code }),
              direct?.profile ? (i) => direct.profile!(i) : undefined,
              hubTarget.profile ? (i) => hubTarget.profile!(i) : undefined,
              () => ({ kind: 'ok', displayName: null }),
            ),
        }
      : {}),
    ...(hasHistory
      ? {
          history: (input): Promise<ConversationHistoryResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code }),
              direct?.history ? (i) => direct.history!(i) : undefined,
              hubTarget.history ? (i) => hubTarget.history!(i) : undefined,
              () => ({ kind: 'failed', retry: false, code: 'HISTORY_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasMedia
      ? {
          media: (input): Promise<ConversationMediaResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code }),
              direct?.media ? (i) => direct.media!(i) : undefined,
              hubTarget.media ? (i) => hubTarget.media!(i) : undefined,
              () => ({ kind: 'failed', retry: false, code: 'MEDIA_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasFetchLead
      ? {
          fetchLead: (input): Promise<ConversationLeadResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code }),
              direct?.fetchLead ? (i) => direct.fetchLead!(i) : undefined,
              hubTarget.fetchLead ? (i) => hubTarget.fetchLead!(i) : undefined,
              () => ({ kind: 'failed', retry: false, code: 'LEADS_UNSUPPORTED' }),
            ),
        }
      : {}),
  };
}

/** Wraps a Social ConversationAdapter so OAuthHubRef secrets are resolved on demand via the external hub (#9255). */
export function withOAuthHubConversationAdapter(
  direct: ConversationAdapter | null,
  client: OAuthHubClient,
  provider: OAuthHubSocialProviderId,
  hubTarget: ConversationAdapter,
  options: OAuthHubAdapterOptions = {},
): ConversationAdapter {
  const graph = new Graph('', options.graphVersion ?? META_DEFAULT_GRAPH_VERSION, options.fetch);
  return wrapConversationWithGraph(direct, hubTarget, client, provider, graph);
}

/** Wraps a Social Publisher (and its optional ConversationAdapter) so OAuthHubRef pointers resolve on demand (#9255). */
export function withOAuthHubPublisher(
  direct: Publisher | null,
  client: OAuthHubClient,
  provider: OAuthHubSocialProviderId,
  hubTarget: Publisher,
  options: OAuthHubAdapterOptions = {},
): Publisher {
  const graph = new Graph('', options.graphVersion ?? META_DEFAULT_GRAPH_VERSION, options.fetch);
  const resolve = makeSecretResolver(provider, client, graph, direct !== null);
  const fallback = direct ?? hubTarget;

  const hasStatus = typeof direct?.status === 'function' || typeof hubTarget.status === 'function';
  const hasReconcile = typeof direct?.reconcile === 'function' || typeof hubTarget.reconcile === 'function';
  const hasMetrics = typeof direct?.metrics === 'function' || typeof hubTarget.metrics === 'function';
  const hasLateId = typeof direct?.lateId === 'function' || typeof hubTarget.lateId === 'function';
  const hasAccountMetrics = typeof direct?.accountMetrics === 'function' || typeof hubTarget.accountMetrics === 'function';
  const hasListRecentPosts = typeof direct?.listRecentPosts === 'function' || typeof hubTarget.listRecentPosts === 'function';
  const hasComment = typeof direct?.comment === 'function' || typeof hubTarget.comment === 'function';
  const hasRepost = typeof direct?.repost === 'function' || typeof hubTarget.repost === 'function';
  const hasPin = typeof direct?.pin === 'function' || typeof hubTarget.pin === 'function';
  const hasSendZnsTemplate = typeof direct?.sendZnsTemplate === 'function' || typeof hubTarget.sendZnsTemplate === 'function';
  const hasSendBroadcast = typeof direct?.sendBroadcast === 'function' || typeof hubTarget.sendBroadcast === 'function';
  const hasGate = typeof direct?.gate === 'function' || typeof hubTarget.gate === 'function';
  const hasPlaylist = typeof direct?.playlist === 'function' || typeof hubTarget.playlist === 'function';
  const hasRemove = typeof direct?.remove === 'function' || typeof hubTarget.remove === 'function';
  const hasEdit = typeof direct?.edit === 'function' || typeof hubTarget.edit === 'function';
  const hasOptions = typeof direct?.options === 'function' || typeof hubTarget.options === 'function';
  const hasAvatarUrl = typeof direct?.avatarUrl === 'function' || typeof hubTarget.avatarUrl === 'function';

  const wrappedConversations =
    hubTarget.conversations || direct?.conversations
      ? wrapConversationWithGraph(direct?.conversations, hubTarget.conversations ?? (direct!.conversations as ConversationAdapter), client, provider, graph)
      : undefined;

  return {
    provider: fallback.provider,
    publishSafety: fallback.publishSafety,
    ...(fallback.callTimeoutMs !== undefined ? { callTimeoutMs: fallback.callTimeoutMs } : {}),
    ...(typeof fallback.refusal === 'function' ? { refusal: (settings: Readonly<Record<string, unknown>>) => fallback.refusal!(settings) } : {}),
    publish: (input) =>
      dispatchSecret(
        resolve,
        input,
        undefined,
        rejectedPublishResult,
        direct ? (i) => direct.publish(i) : undefined,
        (i) => hubTarget.publish(i),
        () => ({ kind: 'rejected', error: 'bad_request', code: 'PUBLISH_UNSUPPORTED' }),
      ),
    ...(hasStatus
      ? {
          status: (input): Promise<PublishResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => {
                if (res.kind === 'rate_limited' || res.kind === 'transient' || res.kind === 'unknown') {
                  return { kind: 'pending', externalRef: input.externalRef, checkAfterSeconds: 60 };
                }
                if (res.kind === 'token_expired') {
                  return rejectedPublishResult(res);
                }
                return { kind: 'unknown', code: res.code };
              },
              direct?.status ? (i) => direct.status!(i) : undefined,
              hubTarget.status ? (i) => hubTarget.status!(i) : undefined,
              () => ({ kind: 'unknown', code: 'STATUS_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasReconcile
      ? {
          reconcile: (input): Promise<ReconcileResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              () => ({ found: 'unknown' }),
              direct?.reconcile ? (i) => direct.reconcile!(i) : undefined,
              hubTarget.reconcile ? (i) => hubTarget.reconcile!(i) : undefined,
              () => ({ found: 'unknown' }),
            ),
        }
      : {}),
    ...(hasMetrics
      ? {
          metrics: (input): Promise<MetricsResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => (res.kind === 'token_expired' ? { refused: 'token_expired' } : null),
              direct?.metrics ? (i) => direct.metrics!(i) : undefined,
              hubTarget.metrics ? (i) => hubTarget.metrics!(i) : undefined,
              () => null,
            ),
        }
      : {}),
    ...(hasLateId
      ? {
          lateId: (input): Promise<LateIdResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => (res.kind === 'token_expired' || res.kind === 'permission' ? { kind: 'refused' } : null),
              direct?.lateId ? (i) => direct.lateId!(i) : undefined,
              hubTarget.lateId ? (i) => hubTarget.lateId!(i) : undefined,
              () => null,
            ),
        }
      : {}),
    ...(hasAccountMetrics
      ? {
          accountMetrics: (input): Promise<AccountMetricsResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => (res.kind === 'token_expired' || res.kind === 'permission' ? { refused: res.kind } : null),
              direct?.accountMetrics ? (i) => direct.accountMetrics!(i) : undefined,
              hubTarget.accountMetrics ? (i) => hubTarget.accountMetrics!(i) : undefined,
              () => null,
            ),
        }
      : {}),
    ...(hasListRecentPosts
      ? {
          listRecentPosts: (input): Promise<RecentPostsResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => (res.kind === 'token_expired' || res.kind === 'permission' ? { refused: res.kind } : null),
              direct?.listRecentPosts ? (i) => direct.listRecentPosts!(i) : undefined,
              hubTarget.listRecentPosts ? (i) => hubTarget.listRecentPosts!(i) : undefined,
              () => null,
            ),
        }
      : {}),
    ...(wrappedConversations ? { conversations: wrappedConversations } : {}),
    ...(hasComment
      ? {
          comment: (input): Promise<CommentResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedCommentResult,
              direct?.comment ? (i) => direct.comment!(i) : undefined,
              hubTarget.comment ? (i) => hubTarget.comment!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'COMMENT_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasRepost
      ? {
          repost: (input): Promise<CommentResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedCommentResult,
              direct?.repost ? (i) => direct.repost!(i) : undefined,
              hubTarget.repost ? (i) => hubTarget.repost!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'REPOST_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasPin
      ? {
          pin: (input): Promise<CommentResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedCommentResult,
              direct?.pin ? (i) => direct.pin!(i) : undefined,
              hubTarget.pin ? (i) => hubTarget.pin!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'PIN_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasSendZnsTemplate
      ? {
          sendZnsTemplate: (input): Promise<ZaloZnsSendResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', code: res.code }),
              direct?.sendZnsTemplate ? (i) => direct.sendZnsTemplate!(i) : undefined,
              hubTarget.sendZnsTemplate ? (i) => hubTarget.sendZnsTemplate!(i) : undefined,
              () => ({ kind: 'failed', code: 'ZNS_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasSendBroadcast
      ? {
          sendBroadcast: (input): Promise<ZaloBroadcastSendResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              (res) => ({ kind: 'failed', code: res.code, sentCount: 0, failedCount: 0 }),
              direct?.sendBroadcast ? (i) => direct.sendBroadcast!(i) : undefined,
              hubTarget.sendBroadcast ? (i) => hubTarget.sendBroadcast!(i) : undefined,
              () => ({ kind: 'failed', code: 'BROADCAST_UNSUPPORTED', sentCount: 0, failedCount: 0 }),
            ),
        }
      : {}),
    ...(hasGate
      ? {
          gate: (input): Promise<CommentResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedCommentResult,
              direct?.gate ? (i) => direct.gate!(i) : undefined,
              hubTarget.gate ? (i) => hubTarget.gate!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'GATE_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasPlaylist
      ? {
          playlist: (input): Promise<CommentResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedCommentResult,
              direct?.playlist ? (i) => direct.playlist!(i) : undefined,
              hubTarget.playlist ? (i) => hubTarget.playlist!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'PLAYLIST_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasRemove
      ? {
          remove: (input): Promise<RemoveResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedRemoveResult,
              direct?.remove ? (i) => direct.remove!(i) : undefined,
              hubTarget.remove ? (i) => hubTarget.remove!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'REMOVE_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasEdit
      ? {
          edit: (input): Promise<EditResult> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              rejectedEditResult,
              direct?.edit ? (i) => direct.edit!(i) : undefined,
              hubTarget.edit ? (i) => hubTarget.edit!(i) : undefined,
              () => ({ kind: 'rejected', error: 'bad_request', code: 'EDIT_UNSUPPORTED' }),
            ),
        }
      : {}),
    ...(hasOptions
      ? {
          options: (input): Promise<ChannelOptionsResult> =>
            dispatchSecret(
              resolve,
              input,
              input.signal,
              (res) => (res.kind === 'token_expired' || res.kind === 'permission' ? { refused: res.kind } : null),
              direct?.options ? (i) => direct.options!(i) : undefined,
              hubTarget.options ? (i) => hubTarget.options!(i) : undefined,
              () => null,
            ),
        }
      : {}),
    ...(hasAvatarUrl
      ? {
          avatarUrl: (input): Promise<string | null> =>
            dispatchSecret(
              resolve,
              input,
              undefined,
              () => null,
              direct?.avatarUrl ? (i) => direct.avatarUrl!(i) : undefined,
              hubTarget.avatarUrl ? (i) => hubTarget.avatarUrl!(i) : undefined,
              () => null,
            ),
        }
      : {}),
  };
}
