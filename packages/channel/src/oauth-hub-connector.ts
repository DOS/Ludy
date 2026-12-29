// SPDX-License-Identifier: AGPL-3.0-only
// External OAuth hub connector and token refresher for Social channels (ADR-0025, #9255).
// Delegates browser OAuth and refresh token lifecycle to a configured external OAuth hub while
// running Ludy's page/account discovery, Threads #3140 opt-in reply-scope probing, and post-selection
// Meta webhook subscriptions (#9012), and storing ONLY sealed OAuthHubRef pointers in Ludy's vault.
import type { ConnectedAccount, Refresher } from './index.ts';
import {
  INSTAGRAM_SCOPES,
  discoverInstagramAccounts,
  subscribeInstagramPageWebhooks,
} from './instagram.ts';
import {
  LINKEDIN_PAGE_SCOPES,
  LINKEDIN_SCOPES,
  LINKEDIN_VERSION,
  LinkedInClient,
  discoverLinkedInMember,
  discoverLinkedInPages,
} from './linkedin.ts';
import {
  FACEBOOK_PAGE_INBOX_SCOPES,
  FACEBOOK_PAGE_SCOPES,
  Graph,
  GraphError,
  META_DEFAULT_GRAPH_VERSION,
  discoverFacebookPages,
  facebookPagePictureUrl,
  resolveMetaPageAccessToken,
  safeHttpsMetaUrl,
  subscribeFacebookPageWebhooks,
  unsubscribeFacebookPageWebhooks,
  type MetaPageRow,
} from './meta.ts';
import { ConnectorError, type AuthorizeInput, type ExchangeInput, type Fetch, type OAuthConnector } from './oauth.ts';
import {
  OAUTH_HUB_UUID_PATTERN,
  isOAuthHubProvider,
  isOAuthHubSocialProvider,
  oauthHubSlugOf,
  parseOAuthHubRef,
  readOAuthHubError,
  serializeOAuthHubRef,
  type OAuthHubClient,
  type OAuthHubCredential,
  type OAuthHubProviderId,
  type OAuthHubSlug,
  type OAuthHubSocialProviderId,
} from './oauth-hub.ts';
import { THREADS_SCOPES, ThreadsClient, discoverThreadsAccount, probeThreadsReplyScope } from './threads.ts';
import { THREADS_REPLY_SCOPES } from './threads-conversation.ts';
import { TIKTOK_SCOPES, TikTokClient, discoverTikTokUser } from './tiktok.ts';
import { X_SCOPES, XClient, discoverXUser } from './x.ts';
import { GoogleClient, YOUTUBE_SCOPES, discoverYouTubeChannel } from './youtube.ts';
import { ZaloClient, discoverZaloOa } from './zalo.ts';

const MAX_ACCOUNTS = 1000;
const NUMERIC_ID = /^\d{1,32}$/;
const YOUTUBE_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const TIKTOK_OPEN_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const LINKEDIN_MEMBER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

function mapHubErrorToConnectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  const parsed = readOAuthHubError(error);
  if (parsed) {
    if (parsed.kind === 'token_expired' || parsed.kind === 'bad_request') {
      return new ConnectorError('invalid_grant', 'OAuth hub rejected the connection', parsed.code);
    }
    if (parsed.kind === 'permission') {
      return new ConnectorError('denied', 'OAuth hub refused the required permission', parsed.code);
    }
    return new ConnectorError('provider', 'OAuth hub could not be reached', parsed.code ?? parsed.kind);
  }
  return new ConnectorError('provider', 'OAuth hub could not be reached');
}

function validAccountId(provider: OAuthHubSocialProviderId, id: string | undefined): id is string {
  if (!id) return false;
  switch (provider) {
    case 'youtube':
      return YOUTUBE_CHANNEL_ID.test(id);
    case 'tiktok':
      return TIKTOK_OPEN_ID.test(id);
    case 'linkedin':
      return LINKEDIN_MEMBER_ID.test(id);
    case 'facebook_page':
    case 'instagram':
    case 'zalo_oa':
    case 'threads':
    case 'linkedin_page':
    case 'x':
      return NUMERIC_ID.test(id);
  }
}

function defaultScopesFor(provider: OAuthHubSocialProviderId): string[] {
  switch (provider) {
    case 'facebook_page':
      return [...FACEBOOK_PAGE_SCOPES];
    case 'instagram':
      return [...INSTAGRAM_SCOPES];
    case 'zalo_oa':
      return ['oa'];
    case 'threads':
      return [...THREADS_SCOPES];
    case 'linkedin':
      return [...LINKEDIN_SCOPES];
    case 'linkedin_page':
      return [...LINKEDIN_PAGE_SCOPES];
    case 'youtube':
      return [...YOUTUBE_SCOPES];
    case 'tiktok':
      return [...TIKTOK_SCOPES];
    case 'x':
      return [...X_SCOPES];
  }
}

function requiredScopesFor(provider: OAuthHubSocialProviderId): readonly string[] {
  switch (provider) {
    case 'facebook_page':
      return FACEBOOK_PAGE_SCOPES;
    case 'instagram':
      return INSTAGRAM_SCOPES;
    case 'linkedin':
      return ['w_member_social'];
    case 'linkedin_page':
      return LINKEDIN_PAGE_SCOPES;
    case 'youtube':
      return YOUTUBE_SCOPES;
    case 'tiktok':
      return ['video.publish'];
    case 'x':
      return ['tweet.read', 'tweet.write', 'users.read', 'media.write'];
    case 'threads':
      return THREADS_SCOPES;
    case 'zalo_oa':
      return [];
  }
}

interface DiscoveredSocialEntry {
  readonly id: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
  readonly refMetadata?: Readonly<Record<string, string>>;
  readonly pageId?: string;
  readonly pageAccessToken?: string;
  readonly grantedByHash?: string;
}

function metaFacebookNeedsSubscribe(scopes: readonly string[]): boolean {
  const granted = new Set(scopes.map((s) => s.toLowerCase()));
  return (
    granted.has('pages_manage_metadata') &&
    (granted.has('pages_read_user_content') || granted.has('pages_messaging') || granted.has('leads_retrieval'))
  );
}

function metaInstagramNeedsSubscribe(scopes: readonly string[]): boolean {
  const granted = new Set(scopes.map((s) => s.toLowerCase()));
  return (
    granted.has('pages_manage_metadata') &&
    (granted.has('instagram_manage_comments') || granted.has('instagram_manage_messages'))
  );
}

const META_TOKEN_ERROR_CODES = new Set(['102', '190', '463', '467', '401']);
const FACEBOOK_INBOX_SCOPE_SET = new Set<string>(FACEBOOK_PAGE_INBOX_SCOPES.map((s) => s.toLowerCase()));

/** Returns true when a Hub-backed Facebook discovery/subscribe error requires fresh Facebook OAuth consent. */
export function isHubFacebookReauthError(error: unknown): boolean {
  if (error instanceof GraphError) {
    if (error.status === 401) return true;
    return error.code !== undefined && META_TOKEN_ERROR_CODES.has(String(error.code));
  }
  if (error instanceof ConnectorError) {
    if (error.kind === 'invalid_grant' || error.kind === 'denied') return true;
    return error.code !== undefined && META_TOKEN_ERROR_CODES.has(error.code);
  }
  const parsed = readOAuthHubError(error);
  if (parsed) {
    if (parsed.kind === 'token_expired' || parsed.kind === 'permission') return true;
    return parsed.code !== undefined && META_TOKEN_ERROR_CODES.has(parsed.code);
  }
  return false;
}

/** Returns true when granted Facebook Page scopes cover the required comment/message scopes (all 3 by default). */
export function hasFacebookInboxScopes(
  scopes: readonly string[],
  required: readonly string[] = ['pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
): boolean {
  const granted = new Set(scopes.map((s) => s.toLowerCase()));
  return required.every((s) => granted.has(s.toLowerCase()));
}

export interface HubFacebookDiscoveryResult {
  readonly scopes: string[];
  readonly expiresAt: Date | null;
  readonly grantedByHash?: string;
  readonly accounts: ConnectedAccount[];
  /** Subscribes a discovered Page using the credential already resolved for this discovery call. */
  readonly subscribe: (account: ConnectedAccount) => Promise<HubWebhookSubscribeStatus>;
  /** Removes Meta webhook subscription using the already-resolved credential when downgrading to publish-only. */
  readonly unsubscribe: (account: ConnectedAccount) => Promise<boolean>;
}

export type HubWebhookSubscribeStatus = 'subscribed' | 'not_needed' | 'failed';

export interface SocialOAuthHubConnectorOptions {
  graphVersion?: string | undefined;
  linkedinVersion?: string | undefined;
  fetch?: Fetch | undefined;
  now?: (() => Date) | undefined;
}

/** OAuthConnector delegating Social provider authorization to a vendor-neutral external OAuth hub (#9255). */
export class SocialOAuthHubConnector implements OAuthConnector {
  readonly provider: OAuthHubSocialProviderId;
  readonly pkce = false;
  private readonly hubSlug: OAuthHubSlug;
  private readonly client: OAuthHubClient;
  private readonly graph: Graph;
  private readonly linkedinVersion: string;
  private readonly fetchImpl: Fetch | undefined;
  private readonly now: () => Date;

  constructor(provider: OAuthHubSocialProviderId, client: OAuthHubClient, options: SocialOAuthHubConnectorOptions = {}) {
    if (!isOAuthHubSocialProvider(provider)) {
      throw new Error(`unsupported Social OAuth hub provider: ${String(provider)}`);
    }
    this.provider = provider;
    this.hubSlug = oauthHubSlugOf(provider);
    this.client = client;
    this.graph = new Graph('', options.graphVersion ?? META_DEFAULT_GRAPH_VERSION, options.fetch);
    this.linkedinVersion = options.linkedinVersion ?? LINKEDIN_VERSION;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL(`${this.client.baseUrl}/oauth/${this.hubSlug}/connect`);
    if (url.origin !== this.client.pinnedOrigin) throw new Error('OAuth hub authorize URL escaped pinned origin');
    url.searchParams.set('app_id', this.client.appId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    if (input.comments === true) {
      url.searchParams.set('comments', 'true');
    }
    return url.toString();
  }

  subscribeSession(): (account: ConnectedAccount) => Promise<void> {
    const cache = new Map<string, Promise<OAuthHubCredential>>();
    const resolveCred = (hubSlug: OAuthHubSlug, hubConnectionId: string) => {
      const key = `${hubSlug}:${hubConnectionId}`;
      let pending = cache.get(key);
      if (!pending) {
        pending = this.client.resolveCredential(hubSlug, hubConnectionId).catch((error) => {
          cache.delete(key);
          throw error;
        });
        cache.set(key, pending);
      }
      return pending;
    };
    return async (account) => {
      await this.subscribeAccount(account, resolveCred);
    };
  }

  async subscribe(account: ConnectedAccount): Promise<void> {
    await this.subscribeAccount(account, (hubSlug, hubConnectionId) =>
      this.client.resolveCredential(hubSlug, hubConnectionId),
    );
  }

  /** Subscribes a hub-backed Facebook Page to Meta webhooks and reports whether subscription succeeded. */
  async subscribeFacebookPage(account: ConnectedAccount): Promise<HubWebhookSubscribeStatus> {
    if (this.provider !== 'facebook_page' || account.provider !== 'facebook_page') return 'not_needed';
    if (!metaFacebookNeedsSubscribe(account.scopes)) return 'not_needed';
    try {
      const ok = await this.subscribeAccount(account, (hubSlug, hubConnectionId) =>
        this.client.resolveCredential(hubSlug, hubConnectionId),
      );
      return ok ? 'subscribed' : 'failed';
    } catch {
      return 'failed';
    }
  }

  private async subscribeAccount(
    account: ConnectedAccount,
    resolveCred: (hubSlug: OAuthHubSlug, hubConnectionId: string) => Promise<OAuthHubCredential>,
  ): Promise<boolean> {
    if (account.provider !== this.provider) return false;
    if (this.provider !== 'facebook_page' && this.provider !== 'instagram') return false;
    if (this.provider === 'facebook_page' && !metaFacebookNeedsSubscribe(account.scopes)) return false;
    if (this.provider === 'instagram' && !metaInstagramNeedsSubscribe(account.scopes)) return false;

    let ref: ReturnType<typeof parseOAuthHubRef>;
    try {
      ref = parseOAuthHubRef(account.secret);
    } catch {
      return false;
    }
    if (!ref || ref.hubSlug !== this.hubSlug) return false;

    let cred: OAuthHubCredential;
    try {
      cred = await resolveCred(ref.hubSlug, ref.hubConnectionId);
    } catch {
      return false;
    }

    if (this.provider === 'facebook_page') {
      if (!NUMERIC_ID.test(account.externalAccountId)) return false;
      const pageToken = await resolveMetaPageAccessToken(this.graph, account.externalAccountId, cred.access_token, cred.metadata).catch(() => null);
      if (!pageToken) return false;
      return subscribeFacebookPageWebhooks(this.graph, account.externalAccountId, pageToken, account.scopes);
    }

    let pageId = ref.metadata?.pageId && NUMERIC_ID.test(ref.metadata.pageId) ? ref.metadata.pageId : undefined;
    let pageToken: string | undefined;
    if (!pageId && Array.isArray(cred.metadata.accounts)) {
      for (const item of cred.metadata.accounts) {
        if (!isRecord(item)) continue;
        const ig = isRecord(item.instagram_business_account) ? item.instagram_business_account : null;
        const igId = firstNonEmptyString(ig?.id, item.id, item.externalAccountId, item.external_account_id);
        const candidatePage = firstNonEmptyString(ig ? item.id : undefined, item.pageId, item.page_id);
        if (igId === account.externalAccountId && candidatePage && NUMERIC_ID.test(candidatePage)) {
          pageId = candidatePage;
          if (typeof item.access_token === 'string' && item.access_token) pageToken = item.access_token;
          break;
        }
      }
    }
    if (!pageId && cred.metadata.token_type !== 'page' && cred.metadata.is_page_token !== true) {
      const discovered = await discoverInstagramAccounts(this.graph, cred.access_token).catch(() => []);
      const match = discovered.find((d) => d.id === account.externalAccountId);
      if (match) {
        pageId = match.pageId;
        pageToken = match.pageAccessToken;
      }
    }
    if (!pageId) return false;
    const resolvedToken = pageToken ?? (await resolveMetaPageAccessToken(this.graph, pageId, cred.access_token, cred.metadata).catch(() => null));
    if (!resolvedToken) return false;
    await subscribeInstagramPageWebhooks(this.graph, pageId, resolvedToken, account.scopes);
    return true;
  }

  private buildConnectedAccount(
    entry: DiscoveredSocialEntry,
    cred: OAuthHubCredential,
    scopes: readonly string[],
    validRootHash: string | undefined,
  ): ConnectedAccount {
    const expiresAtRaw = cred.expires_at ? new Date(cred.expires_at) : null;
    const expiresAt = expiresAtRaw && Number.isFinite(expiresAtRaw.getTime()) ? expiresAtRaw : null;
    const grantedByHash = entry.grantedByHash && HEX_SHA256.test(entry.grantedByHash) ? entry.grantedByHash : validRootHash;
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: this.hubSlug,
      hubConnectionId: cred.connectionId,
      externalAccountId: entry.id,
      ...(entry.refMetadata ? { metadata: entry.refMetadata } : {}),
    });
    return {
      provider: this.provider,
      externalAccountId: entry.id,
      displayName: entry.displayName.slice(0, 200),
      scopes: [...scopes],
      expiresAt,
      secret: refSecret,
      ...(grantedByHash ? { grantedByHash } : {}),
      ...(entry.avatarUrl ? { avatarUrl: entry.avatarUrl } : {}),
    };
  }

  /**
   * Lists Facebook Pages granted to an existing OAuth Hub connection without subscribing webhooks or
   * returning raw provider tokens. Returned ConnectedAccount secrets contain only OAuthHubRef pointers.
   */
  async discoverFacebookGrant(hubConnectionId: string, options?: { comments?: boolean }): Promise<HubFacebookDiscoveryResult> {
    if (this.provider !== 'facebook_page') {
      throw new ConnectorError('provider', 'Facebook Hub discovery is only supported for facebook_page');
    }
    if (!OAUTH_HUB_UUID_PATTERN.test(hubConnectionId)) {
      throw new ConnectorError('invalid_grant', 'OAuth hub returned an invalid connection id', 'BAD_CODE');
    }
    let cred: OAuthHubCredential;
    try {
      cred = await this.client.resolveCredential(this.hubSlug, hubConnectionId);
    } catch (error) {
      throw mapHubErrorToConnectorError(error);
    }
    const expiresAtRaw = cred.expires_at ? new Date(cred.expires_at) : null;
    const expiresAt = expiresAtRaw && Number.isFinite(expiresAtRaw.getTime()) ? expiresAtRaw : null;
    if (expiresAt !== null && expiresAt.getTime() <= this.now().getTime()) {
      throw new ConnectorError('invalid_grant', 'OAuth hub grant expired', 'TOKEN_EXPIRED');
    }
    const rootGrantedByHash = firstNonEmptyString(cred.metadata.grantedByHash, cred.metadata.granted_by_hash);
    const validRootHash = rootGrantedByHash && HEX_SHA256.test(rootGrantedByHash) ? rootGrantedByHash : undefined;

    const resolvedScopes = await this.resolveScopes(cred, options?.comments === true);
    // When caller explicitly opts out of inbox (comments: false), strip inbox scopes so saved connections
    // and webhook subscriptions respect the user's choice.
    const scopes =
      options?.comments === false
        ? resolvedScopes.filter((s) => !FACEBOOK_INBOX_SCOPE_SET.has(s.toLowerCase()))
        : resolvedScopes;
    const discovered = await this.discoverFacebook(cred);
    const accounts = discovered
      .slice(0, MAX_ACCOUNTS)
      .map((entry) => this.buildConnectedAccount(entry, cred, scopes, validRootHash));
    const entryById = new Map(discovered.map((entry) => [entry.id, entry]));
    const subscribe = async (account: ConnectedAccount): Promise<HubWebhookSubscribeStatus> => {
      if (account.provider !== 'facebook_page' || !metaFacebookNeedsSubscribe(account.scopes)) {
        return 'not_needed';
      }
      const entry = entryById.get(account.externalAccountId);
      if (!entry || !NUMERIC_ID.test(entry.id)) return 'failed';
      try {
        const pageToken =
          entry.pageAccessToken ??
          (await resolveMetaPageAccessToken(this.graph, entry.id, cred.access_token, cred.metadata).catch(() => null));
        if (!pageToken) return 'failed';
        const ok = await subscribeFacebookPageWebhooks(this.graph, entry.id, pageToken, account.scopes);
        return ok ? 'subscribed' : 'failed';
      } catch {
        return 'failed';
      }
    };
    const unsubscribe = async (account: ConnectedAccount): Promise<boolean> => {
      if (account.provider !== 'facebook_page') return true;
      const entry = entryById.get(account.externalAccountId);
      if (!entry || !NUMERIC_ID.test(entry.id)) return false;
      try {
        const pageToken =
          entry.pageAccessToken ??
          (await resolveMetaPageAccessToken(this.graph, entry.id, cred.access_token, cred.metadata).catch(() => null));
        if (!pageToken) return false;
        return await unsubscribeFacebookPageWebhooks(this.graph, entry.id, pageToken);
      } catch {
        return false;
      }
    };
    return {
      scopes,
      expiresAt,
      ...(validRootHash ? { grantedByHash: validRootHash } : {}),
      accounts,
      subscribe,
      unsubscribe,
    };
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    if (!OAUTH_HUB_UUID_PATTERN.test(input.code)) {
      throw new ConnectorError('invalid_grant', 'OAuth hub returned an invalid connection id', 'BAD_CODE');
    }
    let cred: OAuthHubCredential;
    try {
      cred = await this.client.resolveCredential(this.hubSlug, input.code);
    } catch (error) {
      throw mapHubErrorToConnectorError(error);
    }

    const rootGrantedByHash = firstNonEmptyString(cred.metadata.grantedByHash, cred.metadata.granted_by_hash);
    const validRootHash = rootGrantedByHash && HEX_SHA256.test(rootGrantedByHash) ? rootGrantedByHash : undefined;

    const scopes = await this.resolveScopes(cred, input.comments === true);
    const discovered = await this.discoverAccounts(cred);

    const accounts: ConnectedAccount[] = [];
    for (const entry of discovered.slice(0, MAX_ACCOUNTS)) {
      if (!input.deferSubscribe) {
        await this.subscribeDiscovered(entry, cred, scopes);
      }
      accounts.push(this.buildConnectedAccount(entry, cred, scopes, validRootHash));
    }
    return accounts;
  }

  private async subscribeDiscovered(entry: DiscoveredSocialEntry, cred: OAuthHubCredential, scopes: readonly string[]): Promise<void> {
    if (this.provider === 'facebook_page' && metaFacebookNeedsSubscribe(scopes)) {
      const pageToken =
        entry.pageAccessToken ??
        (await resolveMetaPageAccessToken(this.graph, entry.id, cred.access_token, cred.metadata).catch(() => null));
      if (pageToken) {
        await subscribeFacebookPageWebhooks(this.graph, entry.id, pageToken, scopes);
      }
      return;
    }
    if (this.provider === 'instagram' && entry.pageId && metaInstagramNeedsSubscribe(scopes)) {
      const pageToken =
        entry.pageAccessToken ??
        (await resolveMetaPageAccessToken(this.graph, entry.pageId, cred.access_token, cred.metadata).catch(() => null));
      if (pageToken) {
        await subscribeInstagramPageWebhooks(this.graph, entry.pageId, pageToken, scopes);
      }
    }
  }

  private async resolveScopes(cred: OAuthHubCredential, commentsRequested: boolean): Promise<string[]> {
    const base = cred.scopes.length > 0 ? [...cred.scopes] : defaultScopesFor(this.provider);
    if (cred.scopes.length > 0) {
      const granted = new Set(cred.scopes.map((s) => s.toLowerCase()));
      const missing = requiredScopesFor(this.provider).filter((s) => !granted.has(s.toLowerCase()));
      if (missing.length > 0) {
        throw new ConnectorError('denied', `OAuth hub grant missing required scopes: ${missing.join(', ')}`, 'MISSING_PERMISSION');
      }
    }
    if (this.provider !== 'threads') return base;
    const withoutReplies = base.filter((s) => s.toLowerCase() !== 'threads_read_replies');
    // Enforce #3140 and #3133: strip reply scope by default and live-probe /me/replies whenever requested.
    if (!commentsRequested) return withoutReplies;
    const client = new ThreadsClient(this.fetchImpl);
    const hasReplies = await probeThreadsReplyScope(client, cred.access_token);
    return hasReplies ? [...withoutReplies, ...THREADS_REPLY_SCOPES] : withoutReplies;
  }

  private async discoverAccounts(cred: OAuthHubCredential): Promise<DiscoveredSocialEntry[]> {
    switch (this.provider) {
      case 'facebook_page':
        return this.discoverFacebook(cred);
      case 'instagram':
        return this.discoverInstagram(cred);
      case 'linkedin_page':
        return this.discoverLinkedInPagesAccount(cred);
      case 'youtube':
      case 'zalo_oa':
      case 'tiktok':
      case 'threads':
      case 'linkedin':
      case 'x':
        return this.discoverSingleAccount(cred);
    }
  }

  private async discoverFacebook(cred: OAuthHubCredential): Promise<DiscoveredSocialEntry[]> {
    const rawAccounts = Array.isArray(cred.metadata.accounts) ? cred.metadata.accounts : null;
    if (rawAccounts && rawAccounts.length > 0) {
      const out: DiscoveredSocialEntry[] = [];
      const seen = new Set<string>();
      for (const item of rawAccounts) {
        if (!isRecord(item)) continue;
        if (Array.isArray(item.tasks) && !item.tasks.includes('CREATE_CONTENT')) continue;
        const id = firstNonEmptyString(item.id, item.externalAccountId, item.external_account_id);
        if (!id || !NUMERIC_ID.test(id) || seen.has(id)) continue;
        seen.add(id);
        const name = firstNonEmptyString(item.name, item.displayName, item.display_name) ?? `Facebook Page ${id}`;
        const avatarUrl =
          facebookPagePictureUrl(item as { picture?: MetaPageRow['picture'] }) ??
          safeHttpsMetaUrl(firstNonEmptyString(item.avatarUrl, item.avatar_url, item.profile_picture_url));
        const pageAccessToken = typeof item.access_token === 'string' && item.access_token ? item.access_token : undefined;
        const grantedByHash = firstNonEmptyString(item.grantedByHash, item.granted_by_hash);
        out.push({
          id,
          displayName: name.slice(0, 200),
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(pageAccessToken ? { pageAccessToken } : {}),
          ...(grantedByHash ? { grantedByHash } : {}),
        });
      }
      return out;
    }

    if ((cred.metadata.token_type === 'page' || cred.metadata.is_page_token === true) && cred.external_account_id && NUMERIC_ID.test(cred.external_account_id)) {
      const name = firstNonEmptyString(cred.metadata.displayName, cred.metadata.display_name, cred.metadata.name) ?? `Facebook Page ${cred.external_account_id}`;
      const avatarUrl = safeHttpsMetaUrl(firstNonEmptyString(cred.metadata.avatarUrl, cred.metadata.avatar_url));
      return [{ id: cred.external_account_id, displayName: name.slice(0, 200), pageAccessToken: cred.access_token, ...(avatarUrl ? { avatarUrl } : {}) }];
    }

    const pages = await discoverFacebookPages(this.graph, cred.access_token);
    return pages.map((page) => ({
      id: page.id,
      displayName: page.displayName,
      pageAccessToken: page.accessToken,
      ...(page.avatarUrl ? { avatarUrl: page.avatarUrl } : {}),
    }));
  }

  private async discoverInstagram(cred: OAuthHubCredential): Promise<DiscoveredSocialEntry[]> {
    const rawAccounts = Array.isArray(cred.metadata.accounts) ? cred.metadata.accounts : null;
    if (rawAccounts && rawAccounts.length > 0) {
      const out: DiscoveredSocialEntry[] = [];
      const seen = new Set<string>();
      for (const item of rawAccounts) {
        if (!isRecord(item)) continue;
        if (Array.isArray(item.tasks) && !item.tasks.includes('CREATE_CONTENT')) continue;
        const ig = isRecord(item.instagram_business_account) ? item.instagram_business_account : null;
        if (ig) {
          const igId = typeof ig.id === 'string' ? ig.id.trim() : '';
          const pageId = firstNonEmptyString(item.id, item.pageId, item.page_id);
          if (!NUMERIC_ID.test(igId) || !pageId || !NUMERIC_ID.test(pageId) || seen.has(igId)) continue;
          seen.add(igId);
          const handle =
            typeof ig.username === 'string' && ig.username.trim()
              ? `@${ig.username.trim()}`
              : typeof ig.name === 'string' && ig.name.trim()
                ? ig.name.trim()
                : `Instagram ${igId}`;
          const avatarUrl = safeHttpsMetaUrl(ig.profile_picture_url ?? firstNonEmptyString(item.avatarUrl, item.avatar_url));
          const pageAccessToken = typeof item.access_token === 'string' && item.access_token ? item.access_token : undefined;
          const grantedByHash = firstNonEmptyString(item.grantedByHash, item.granted_by_hash);
          out.push({
            id: igId,
            displayName: handle.slice(0, 200),
            pageId,
            refMetadata: { pageId },
            ...(pageAccessToken ? { pageAccessToken } : {}),
            ...(avatarUrl ? { avatarUrl } : {}),
            ...(grantedByHash ? { grantedByHash } : {}),
          });
          continue;
        }
        const igId = firstNonEmptyString(item.id, item.externalAccountId, item.external_account_id);
        const pageId = firstNonEmptyString(item.pageId, item.page_id);
        if (!igId || !NUMERIC_ID.test(igId) || !pageId || !NUMERIC_ID.test(pageId) || seen.has(igId)) continue;
        seen.add(igId);
        const username = firstNonEmptyString(item.username);
        const displayName = username ? `@${username.replace(/^@/, '')}` : firstNonEmptyString(item.displayName, item.display_name, item.name) ?? `Instagram ${igId}`;
        const avatarUrl = safeHttpsMetaUrl(firstNonEmptyString(item.avatarUrl, item.avatar_url, item.profile_picture_url));
        const pageAccessToken = typeof item.access_token === 'string' && item.access_token ? item.access_token : undefined;
        const grantedByHash = firstNonEmptyString(item.grantedByHash, item.granted_by_hash);
        out.push({
          id: igId,
          displayName: displayName.slice(0, 200),
          pageId,
          refMetadata: { pageId },
          ...(pageAccessToken ? { pageAccessToken } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(grantedByHash ? { grantedByHash } : {}),
        });
      }
      return out;
    }

    if ((cred.metadata.token_type === 'page' || cred.metadata.is_page_token === true) && cred.external_account_id && NUMERIC_ID.test(cred.external_account_id)) {
      const pageId = firstNonEmptyString(cred.metadata.pageId, cred.metadata.page_id);
      const validPageId = pageId && NUMERIC_ID.test(pageId) ? pageId : undefined;
      const username = firstNonEmptyString(cred.metadata.username);
      const displayName = username
        ? `@${username.replace(/^@/, '')}`
        : firstNonEmptyString(cred.metadata.displayName, cred.metadata.display_name, cred.metadata.name) ?? `Instagram ${cred.external_account_id}`;
      const avatarUrl = safeHttpsMetaUrl(firstNonEmptyString(cred.metadata.avatarUrl, cred.metadata.avatar_url, cred.metadata.profile_picture_url));
      return [
        {
          id: cred.external_account_id,
          displayName: displayName.slice(0, 200),
          ...(validPageId ? { pageId: validPageId, refMetadata: { pageId: validPageId } } : {}),
          pageAccessToken: cred.access_token,
          ...(avatarUrl ? { avatarUrl } : {}),
        },
      ];
    }

    const items = await discoverInstagramAccounts(this.graph, cred.access_token);
    return items.map((item) => ({
      id: item.id,
      displayName: item.displayName,
      pageId: item.pageId,
      refMetadata: { pageId: item.pageId },
      pageAccessToken: item.pageAccessToken,
      ...(item.avatarUrl ? { avatarUrl: item.avatarUrl } : {}),
    }));
  }

  private async discoverLinkedInPagesAccount(cred: OAuthHubCredential): Promise<DiscoveredSocialEntry[]> {
    const rawAccounts = Array.isArray(cred.metadata.accounts) ? cred.metadata.accounts : null;
    if (rawAccounts && rawAccounts.length > 0) {
      const hasVerifiedAcl = rawAccounts.every(
        (item) => isRecord(item) && typeof item.role === 'string' && typeof item.state === 'string',
      );
      if (hasVerifiedAcl) {
        const out: DiscoveredSocialEntry[] = [];
        const seen = new Set<string>();
        for (const item of rawAccounts) {
          if (!isRecord(item)) continue;
          if (item.role !== 'ADMINISTRATOR' || item.state !== 'APPROVED') continue;
          const id = firstNonEmptyString(item.id, item.externalAccountId, item.external_account_id);
          if (!id || !NUMERIC_ID.test(id) || seen.has(id)) continue;
          seen.add(id);
          const name = firstNonEmptyString(item.name, item.displayName, item.display_name) ?? `LinkedIn Page ${id}`;
          const avatarUrl = safeHttpsMetaUrl(firstNonEmptyString(item.avatarUrl, item.avatar_url));
          out.push({ id, displayName: name.slice(0, 200), ...(avatarUrl ? { avatarUrl } : {}) });
        }
        return out;
      }
    }

    const client = new LinkedInClient(this.linkedinVersion, this.fetchImpl);
    const pages = await discoverLinkedInPages(client, cred.access_token);
    return pages.map((page) => ({ id: page.id, displayName: page.displayName }));
  }

  private async discoverSingleAccount(cred: OAuthHubCredential): Promise<DiscoveredSocialEntry[]> {
    const firstAccount = Array.isArray(cred.metadata.accounts) && isRecord(cred.metadata.accounts[0]) ? cred.metadata.accounts[0] : null;
    const candidateId = firstNonEmptyString(
      firstAccount?.externalAccountId,
      firstAccount?.external_account_id,
      firstAccount?.id,
      cred.external_account_id,
      cred.metadata.externalAccountId,
      cred.metadata.external_account_id,
    );
    const candidateName = firstNonEmptyString(
      firstAccount?.displayName,
      firstAccount?.display_name,
      firstAccount?.name,
      cred.metadata.displayName,
      cred.metadata.display_name,
      cred.metadata.name,
    );
    const candidateAvatar = safeHttpsMetaUrl(
      firstNonEmptyString(firstAccount?.avatarUrl, firstAccount?.avatar_url, cred.metadata.avatarUrl, cred.metadata.avatar_url),
    );
    const candidateHash = firstNonEmptyString(firstAccount?.grantedByHash, firstAccount?.granted_by_hash);

    if (validAccountId(this.provider, candidateId) && candidateName) {
      return [
        {
          id: candidateId,
          displayName: candidateName.slice(0, 200),
          ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}),
          ...(candidateHash ? { grantedByHash: candidateHash } : {}),
        },
      ];
    }

    switch (this.provider) {
      case 'youtube': {
        const discovered = await discoverYouTubeChannel(new GoogleClient({ hubBacked: true }, this.fetchImpl), cred.access_token);
        return [{ ...discovered, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      case 'zalo_oa': {
        const discovered = await discoverZaloOa(new ZaloClient({ hubBacked: true }, this.fetchImpl), cred.access_token);
        return [{ ...discovered, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      case 'tiktok': {
        const hint = validAccountId('tiktok', candidateId) ? candidateId : undefined;
        const discovered = await discoverTikTokUser(new TikTokClient({ hubBacked: true }, this.fetchImpl), cred.access_token, hint);
        return [{ id: discovered.openId, displayName: discovered.displayName, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      case 'threads': {
        const discovered = await discoverThreadsAccount(new ThreadsClient(this.fetchImpl), cred.access_token);
        return [{ ...discovered, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      case 'linkedin': {
        const discovered = await discoverLinkedInMember(new LinkedInClient(this.linkedinVersion, this.fetchImpl), cred.access_token);
        return [{ ...discovered, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      case 'x': {
        const discovered = await discoverXUser(new XClient({ hubBacked: true }, this.fetchImpl), cred.access_token);
        return [{ ...discovered, ...(candidateAvatar ? { avatarUrl: candidateAvatar } : {}) }];
      }
      default:
        return [];
    }
  }
}

export type TokenRefresher = Refresher;

export interface OAuthHubRefresherOptions {
  directRefresher?: Refresher | undefined;
  horizonSeconds?: number | undefined;
  now?: (() => Date) | undefined;
}

/** Token refresher delegating OAuthHubRef lifecycle checks to the external hub while passing non-hub direct secrets through. */
export class OAuthHubRefresher implements Refresher {
  readonly provider: OAuthHubProviderId;
  readonly horizonSeconds: number;
  private readonly hubSlug: OAuthHubSlug;
  private readonly client: OAuthHubClient;
  private readonly directRefresher: Refresher | undefined;
  private readonly now: () => Date;

  constructor(provider: OAuthHubProviderId, client: OAuthHubClient, options: OAuthHubRefresherOptions = {}) {
    if (!isOAuthHubProvider(provider)) throw new Error(`unsupported OAuth hub provider: ${String(provider)}`);
    this.provider = provider;
    this.hubSlug = oauthHubSlugOf(provider);
    this.client = client;
    this.directRefresher = options.directRefresher;
    this.horizonSeconds = options.horizonSeconds ?? options.directRefresher?.horizonSeconds ?? 6 * 3600;
    this.now = options.now ?? (() => new Date());
  }

  async refresh(secret: string): Promise<{ secret: string; expiresAt: Date | null } | { refused: string } | { failed: string } | { skipped: 'recent' }> {
    let ref: ReturnType<typeof parseOAuthHubRef>;
    try {
      ref = parseOAuthHubRef(secret);
    } catch {
      return { refused: 'BAD_SECRET' };
    }
    if (ref === null) {
      if (this.directRefresher) return this.directRefresher.refresh(secret);
      return { skipped: 'recent' };
    }
    if (ref.hubSlug !== this.hubSlug) {
      return { refused: 'PROVIDER_MISMATCH' };
    }
    try {
      const cred = await this.client.resolveCredential(ref.hubSlug, ref.hubConnectionId);
      const expiresAt = cred.expires_at ? new Date(cred.expires_at) : null;
      const validExpiresAt = expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null;
      if (validExpiresAt !== null && validExpiresAt.getTime() <= this.now().getTime()) {
        return { failed: 'TOKEN_EXPIRED' };
      }
      // Keep ONLY the sealed OAuthHubRef pointer in Ludy; never persist raw provider tokens.
      return { secret, expiresAt: validExpiresAt };
    } catch (error) {
      const parsed = readOAuthHubError(error);
      if (parsed) {
        if (parsed.kind === 'token_expired' || parsed.kind === 'permission') {
          return { refused: parsed.code ?? 'token_expired' };
        }
        return { failed: parsed.code ?? parsed.kind };
      }
      return { failed: 'HUB_ERROR' };
    }
  }
}
