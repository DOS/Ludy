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
  | { readonly ok: true; readonly isHub: boolean; readonly secret: string }
  | { readonly ok: false; readonly kind: OAuthHubErrorKind; readonly code: string; readonly retryAt?: Date | undefined };

function classifyFailure(error: unknown): { ok: false; kind: OAuthHubErrorKind; code: string; retryAt?: Date | undefined } {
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

async function resolveSocialSecret(
  provider: OAuthHubSocialProviderId,
  secret: string,
  client: OAuthHubClient,
  graph: Graph,
  allowDirect: boolean,
  signal?: AbortSignal,
): Promise<SecretResolution> {
  let ref: ReturnType<typeof parseOAuthHubRef>;
  try {
    ref = parseOAuthHubRef(secret);
  } catch (error) {
    return classifyFailure(error);
  }
  if (ref === null) {
    if (!allowDirect) return { ok: false, kind: 'token_expired', code: 'NO_HUB_REF' };
    return { ok: true, isHub: false, secret };
  }
  if (ref.hubSlug !== oauthHubSlugOf(provider)) {
    return { ok: false, kind: 'permission', code: 'PROVIDER_MISMATCH' };
  }
  try {
    const cred = await client.resolveCredential(ref.hubSlug, ref.hubConnectionId, signal);
    if (provider === 'facebook_page') {
      const pageToken = await resolveMetaPageAccessToken(graph, ref.externalAccountId, cred.access_token, cred.metadata);
      return { ok: true, isHub: true, secret: JSON.stringify({ accessToken: pageToken }) };
    }
    if (provider === 'instagram') {
      let pageId = ref.metadata?.pageId && NUMERIC_ID.test(ref.metadata.pageId) ? ref.metadata.pageId : undefined;
      let pageAccessToken: string | undefined;
      const metaMatch = findInstagramPageMeta(cred.metadata.accounts, ref.externalAccountId);
      if (!pageId && metaMatch.pageId) pageId = metaMatch.pageId;
      if (metaMatch.pageAccessToken) pageAccessToken = metaMatch.pageAccessToken;
      const isPageToken = cred.metadata.token_type === 'page' || cred.metadata.is_page_token === true;
      if (!pageId && !isPageToken) {
        try {
          const discovered = await discoverInstagramAccounts(graph, cred.access_token);
          const matched = discovered.find((d) => d.id === ref.externalAccountId);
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
    }
    return { ok: true, isHub: true, secret: JSON.stringify({ accessToken: cred.access_token }) };
  } catch (error) {
    return classifyFailure(error);
  }
}

type SecretFailure = Extract<SecretResolution, { ok: false }>;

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
  const resolve = (secret: string) => resolveSocialSecret(provider, secret, client, graph, direct !== null && direct !== undefined);
  const pick = (isHub: boolean): ConversationAdapter => (isHub ? hubTarget : (direct as ConversationAdapter));

  const hasHide = typeof direct?.hide === 'function' || typeof hubTarget.hide === 'function';
  const hasProfile = typeof direct?.profile === 'function' || typeof hubTarget.profile === 'function';
  const hasHistory = typeof direct?.history === 'function' || typeof hubTarget.history === 'function';
  const hasMedia = typeof direct?.media === 'function' || typeof hubTarget.media === 'function';
  const hasFetchLead = typeof direct?.fetchLead === 'function' || typeof hubTarget.fetchLead === 'function';

  return {
    provider: (direct ?? hubTarget).provider,
    reply: async (input): Promise<ConversationCallResult> => {
      const res = await resolve(input.secret);
      if (!res.ok) {
        return {
          kind: 'rejected',
          error: conversationErrorKind(res.kind),
          code: res.code,
          ...(res.retryAt ? { retryAt: res.retryAt } : {}),
        };
      }
      return pick(res.isHub).reply({ ...input, secret: res.secret });
    },
    ...(hasHide
      ? {
          hide: async (input): Promise<ConversationHideResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) {
              return {
                kind: 'rejected',
                error: conversationErrorKind(res.kind),
                code: res.code,
                ...(res.retryAt ? { retryAt: res.retryAt } : {}),
              };
            }
            const target = pick(res.isHub);
            if (!target.hide) return { kind: 'rejected', error: 'bad_request', code: 'HIDE_UNSUPPORTED' };
            return target.hide({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasProfile
      ? {
          profile: async (input): Promise<ConversationProfileResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code };
            const target = pick(res.isHub);
            if (!target.profile) return { kind: 'ok', displayName: null };
            return target.profile({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasHistory
      ? {
          history: async (input): Promise<ConversationHistoryResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code };
            const target = pick(res.isHub);
            if (!target.history) return { kind: 'failed', retry: false, code: 'HISTORY_UNSUPPORTED' };
            return target.history({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasMedia
      ? {
          media: async (input): Promise<ConversationMediaResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code };
            const target = pick(res.isHub);
            if (!target.media) return { kind: 'failed', retry: false, code: 'MEDIA_UNSUPPORTED' };
            return target.media({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasFetchLead
      ? {
          fetchLead: async (input): Promise<ConversationLeadResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', retry: isRetryableFailure(res.kind), code: res.code };
            const target = pick(res.isHub);
            if (!target.fetchLead) return { kind: 'failed', retry: false, code: 'LEADS_UNSUPPORTED' };
            return target.fetchLead({ ...input, secret: res.secret });
          },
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
  const allowDirect = direct !== null;
  const resolve = (secret: string, signal?: AbortSignal) => resolveSocialSecret(provider, secret, client, graph, allowDirect, signal);
  const pick = (isHub: boolean): Publisher => (isHub ? hubTarget : (direct as Publisher));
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
    publish: async (input) => {
      const res = await resolve(input.secret);
      if (!res.ok) return rejectedPublishResult(res);
      return pick(res.isHub).publish({ ...input, secret: res.secret });
    },
    ...(hasStatus
      ? {
          status: async (input): Promise<PublishResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) {
              if (res.kind === 'rate_limited' || res.kind === 'transient' || res.kind === 'unknown') {
                return { kind: 'pending', externalRef: input.externalRef, checkAfterSeconds: 60 };
              }
              if (res.kind === 'token_expired') {
                return rejectedPublishResult(res);
              }
              return { kind: 'unknown', code: res.code };
            }
            const target = pick(res.isHub);
            if (!target.status) return { kind: 'unknown', code: 'STATUS_UNSUPPORTED' };
            return target.status({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasReconcile
      ? {
          reconcile: async (input): Promise<ReconcileResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { found: 'unknown' };
            const target = pick(res.isHub);
            if (!target.reconcile) return { found: 'unknown' };
            return target.reconcile({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasMetrics
      ? {
          metrics: async (input): Promise<MetricsResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return res.kind === 'token_expired' ? { refused: 'token_expired' } : null;
            const target = pick(res.isHub);
            if (!target.metrics) return null;
            return target.metrics({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasLateId
      ? {
          lateId: async (input): Promise<LateIdResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return res.kind === 'token_expired' || res.kind === 'permission' ? { kind: 'refused' } : null;
            const target = pick(res.isHub);
            if (!target.lateId) return null;
            return target.lateId({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasAccountMetrics
      ? {
          accountMetrics: async (input): Promise<AccountMetricsResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) {
              if (res.kind === 'token_expired' || res.kind === 'permission') return { refused: res.kind };
              return null;
            }
            const target = pick(res.isHub);
            if (!target.accountMetrics) return null;
            return target.accountMetrics({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasListRecentPosts
      ? {
          listRecentPosts: async (input): Promise<RecentPostsResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) {
              if (res.kind === 'token_expired' || res.kind === 'permission') return { refused: res.kind };
              return null;
            }
            const target = pick(res.isHub);
            if (!target.listRecentPosts) return null;
            return target.listRecentPosts({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(wrappedConversations ? { conversations: wrappedConversations } : {}),
    ...(hasComment
      ? {
          comment: async (input): Promise<CommentResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedCommentResult(res);
            const target = pick(res.isHub);
            if (!target.comment) return { kind: 'rejected', error: 'bad_request', code: 'COMMENT_UNSUPPORTED' };
            return target.comment({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasRepost
      ? {
          repost: async (input): Promise<CommentResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedCommentResult(res);
            const target = pick(res.isHub);
            if (!target.repost) return { kind: 'rejected', error: 'bad_request', code: 'REPOST_UNSUPPORTED' };
            return target.repost({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasPin
      ? {
          pin: async (input): Promise<CommentResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedCommentResult(res);
            const target = pick(res.isHub);
            if (!target.pin) return { kind: 'rejected', error: 'bad_request', code: 'PIN_UNSUPPORTED' };
            return target.pin({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasSendZnsTemplate
      ? {
          sendZnsTemplate: async (input): Promise<ZaloZnsSendResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', code: res.code };
            const target = pick(res.isHub);
            if (!target.sendZnsTemplate) return { kind: 'failed', code: 'ZNS_UNSUPPORTED' };
            return target.sendZnsTemplate({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasSendBroadcast
      ? {
          sendBroadcast: async (input): Promise<ZaloBroadcastSendResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return { kind: 'failed', code: res.code, sentCount: 0, failedCount: 0 };
            const target = pick(res.isHub);
            if (!target.sendBroadcast) return { kind: 'failed', code: 'BROADCAST_UNSUPPORTED', sentCount: 0, failedCount: 0 };
            return target.sendBroadcast({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasGate
      ? {
          gate: async (input): Promise<CommentResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedCommentResult(res);
            const target = pick(res.isHub);
            if (!target.gate) return { kind: 'rejected', error: 'bad_request', code: 'GATE_UNSUPPORTED' };
            return target.gate({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasPlaylist
      ? {
          playlist: async (input): Promise<CommentResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedCommentResult(res);
            const target = pick(res.isHub);
            if (!target.playlist) return { kind: 'rejected', error: 'bad_request', code: 'PLAYLIST_UNSUPPORTED' };
            return target.playlist({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasRemove
      ? {
          remove: async (input): Promise<RemoveResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedRemoveResult(res);
            const target = pick(res.isHub);
            if (!target.remove) return { kind: 'rejected', error: 'bad_request', code: 'REMOVE_UNSUPPORTED' };
            return target.remove({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasEdit
      ? {
          edit: async (input): Promise<EditResult> => {
            const res = await resolve(input.secret);
            if (!res.ok) return rejectedEditResult(res);
            const target = pick(res.isHub);
            if (!target.edit) return { kind: 'rejected', error: 'bad_request', code: 'EDIT_UNSUPPORTED' };
            return target.edit({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasOptions
      ? {
          options: async (input): Promise<ChannelOptionsResult> => {
            const res = await resolve(input.secret, input.signal);
            if (!res.ok) {
              if (res.kind === 'token_expired' || res.kind === 'permission') return { refused: res.kind };
              return null;
            }
            const target = pick(res.isHub);
            if (!target.options) return null;
            return target.options({ ...input, secret: res.secret });
          },
        }
      : {}),
    ...(hasAvatarUrl
      ? {
          avatarUrl: async (input): Promise<string | null> => {
            const res = await resolve(input.secret);
            if (!res.ok) return null;
            const target = pick(res.isHub);
            if (!target.avatarUrl) return null;
            return target.avatarUrl({ ...input, secret: res.secret });
          },
        }
      : {}),
  };
}
