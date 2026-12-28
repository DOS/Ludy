// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Microsoft 365 / Outlook Graph OAuth 2.0 PKCE connector (#13414, ADR-0071).
// All outbound calls go strictly through @ludy/kernel-runtime guardedRequest on official Microsoft hosts.
import { DomainError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import {
  assertAllowedOAuthMailboxUrl,
  extractBareEmail,
  providerOAuthJsonRequest,
  type MailboxRequestFn,
} from './mailbox-oauth.ts';
import {
  zWebmailOAuthSecret,
  type WebmailFolderKind,
  type WebmailFolderSummary,
  type WebmailOAuthAuthorizeArgs,
  type WebmailOAuthExchangeResult,
  type WebmailOAuthSecret,
  type WebmailRevokeResult,
} from './webmail-types.ts';

export const LUDY_MAIL_OUTLOOK_SCOPES = [
  'offline_access',
  'openid',
  'profile',
  'email',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
] as const;

const TENANT_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

const OUTLOOK_WELL_KNOWN_FOLDERS = [
  'inbox',
  'sentitems',
  'drafts',
  'archive',
  'junkemail',
  'deleteditems',
] as const;

function classifyOutlookFolder(wellKnownName: string | undefined, displayName: string): { kind: WebmailFolderKind; sortOrder: number } {
  const key = (wellKnownName ?? displayName).trim().toLowerCase();
  switch (key) {
    case 'inbox':
      return { kind: 'inbox', sortOrder: 10 };
    case 'sentitems':
    case 'sent items':
      return { kind: 'sent', sortOrder: 20 };
    case 'drafts':
      return { kind: 'drafts', sortOrder: 30 };
    case 'archive':
      return { kind: 'archive', sortOrder: 40 };
    case 'junkemail':
    case 'junk email':
      return { kind: 'spam', sortOrder: 50 };
    case 'deleteditems':
    case 'deleted items':
      return { kind: 'trash', sortOrder: 60 };
    default:
      return { kind: 'custom', sortOrder: 100 };
  }
}

export class LudyMailOutlookConnector {
  readonly provider = 'outlook' as const;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tenant: string;
  private readonly requestFn: MailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    tenant?: string;
    requestFn?: MailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    const candidate = opts.tenant?.trim() || 'common';
    this.tenant = TENANT_SEGMENT_RE.test(candidate) ? candidate : 'common';
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: WebmailOAuthAuthorizeArgs): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
      prompt: 'select_account',
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  async exchangeCode(args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<WebmailOAuthExchangeResult> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
      code_verifier: args.codeVerifier,
    });
    const tokenRes = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      'outlook',
      `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(form.toString(), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.data?.access_token) {
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Failed to exchange Microsoft Outlook OAuth authorization code');
    }

    const rawScope = typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope.trim() : '';
    const granted = new Set(rawScope ? rawScope.split(/\s+/).map((s) => s.toLowerCase()) : []);
    if (!granted.has('mail.readwrite') || !granted.has('mail.send')) {
      throw new DomainError(
        'MAILBOX_SCOPE_MISSING',
        422,
        'Microsoft Outlook mailbox requires Mail.ReadWrite and Mail.Send permissions',
      );
    }

    const meRes = await providerOAuthJsonRequest<{
      mail?: string | null;
      userPrincipalName?: string | null;
      displayName?: string | null;
    }>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    const emailAddress = extractBareEmail(meRes.data?.mail) ?? extractBareEmail(meRes.data?.userPrincipalName);
    if (meRes.status < 200 || meRes.status >= 300 || !emailAddress) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Failed to read connected Microsoft Outlook profile');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? LUDY_MAIL_OUTLOOK_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);

    return {
      emailAddress,
      displayName: (meRes.data?.displayName?.trim() || emailAddress).slice(0, 200),
      scopes,
      expiresAt,
      secret: zWebmailOAuthSecret.parse({
        kind: 'oauth',
        accessToken: tokenRes.data.access_token,
        refreshToken: tokenRes.data.refresh_token ?? null,
        scopes,
        expiresAt,
      }),
    };
  }

  async refreshToken(refreshToken: string): Promise<WebmailOAuthSecret> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: LUDY_MAIL_OUTLOOK_SCOPES.join(' '),
    });
    const res = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
    }>(
      'outlook',
      `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(form.toString(), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      const revoked = res.data?.error === 'invalid_grant';
      throw new DomainError('OAUTH_REFRESH_FAILED', revoked ? 401 : 503, 'Microsoft Outlook token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? LUDY_MAIL_OUTLOOK_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);
    return zWebmailOAuthSecret.parse({
      kind: 'oauth',
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token ?? refreshToken,
      scopes,
      expiresAt,
    });
  }

  async revokeToken(_token: string): Promise<WebmailRevokeResult> {
    // Microsoft Identity Platform does not expose an unprivileged single-token revoke endpoint;
    // dropping the sealed credential locally terminates all Ludy access immediately.
    return { revoked: true };
  }

  private async resolveWellKnownFolderIds(accessToken: string): Promise<Map<string, string>> {
    const wellKnownById = new Map<string, string>();
    const results = await Promise.all(
      OUTLOOK_WELL_KNOWN_FOLDERS.map(async (wellKnownName) => {
        const res = await providerOAuthJsonRequest<{ id?: string }>(
          'outlook',
          `https://graph.microsoft.com/v1.0/me/mailFolders/${wellKnownName}?$select=id`,
          {
            method: 'GET',
            headers: { authorization: `Bearer ${accessToken}` },
          },
          this.requestFn,
          this.egressOverrides,
          'Ludy-Mail/1',
        );
        return { wellKnownName, res };
      }),
    );
    for (const { wellKnownName, res } of results) {
      if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
      if (res.status === 404) continue;
      if (res.status >= 200 && res.status < 300 && res.data?.id) {
        wellKnownById.set(res.data.id, wellKnownName);
      }
    }
    return wellKnownById;
  }

  async listFolders(accessToken: string): Promise<WebmailFolderSummary[]> {
    const MAX_GRAPH_PAGES = 20;
    const MAX_FOLDERS = 500;
    const wellKnownById = await this.resolveWellKnownFolderIds(accessToken);
    const folders: WebmailFolderSummary[] = [];
    const seenIds = new Set<string>();
    const queue: Array<{ url: string; prefix: string }> = [
      {
        url: 'https://graph.microsoft.com/v1.0/me/mailFolders?$top=100&$select=id,displayName,childFolderCount',
        prefix: '',
      },
    ];
    let pagesFetched = 0;
    let customSort = 100;

    while (queue.length > 0 && pagesFetched < MAX_GRAPH_PAGES && folders.length < MAX_FOLDERS) {
      const next = queue.shift()!;
      const validated = assertAllowedOAuthMailboxUrl('outlook', next.url);
      if (validated.hostname.toLowerCase() !== 'graph.microsoft.com') {
        throw new DomainError('MAILBOX_HOST_BLOCKED', 400, 'Microsoft Graph pagination link must target graph.microsoft.com');
      }
      pagesFetched += 1;
      const res = await providerOAuthJsonRequest<{
        value?: Array<{ id?: string; displayName?: string; childFolderCount?: number }>;
        '@odata.nextLink'?: string;
      }>(
        'outlook',
        validated.toString(),
        {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}` },
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
      if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
      if (res.status < 200 || res.status >= 300) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph folder list failed (HTTP ${res.status})`);
      }

      for (const item of res.data?.value ?? []) {
        if (folders.length >= MAX_FOLDERS) break;
        if (!item.id || !item.displayName || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        const fullName = next.prefix ? `${next.prefix}/${item.displayName}` : item.displayName;
        const cls = next.prefix
          ? { kind: 'custom' as const, sortOrder: 100 }
          : classifyOutlookFolder(wellKnownById.get(item.id), item.displayName);
        folders.push({
          providerFolderId: item.id.slice(0, 256),
          name: fullName.slice(0, 200),
          kind: cls.kind,
          sortOrder: cls.kind === 'custom' ? customSort++ : cls.sortOrder,
        });
        if ((item.childFolderCount ?? 0) > 0 && pagesFetched + queue.length < MAX_GRAPH_PAGES) {
          queue.push({
            url: `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(item.id)}/childFolders?$top=100&$select=id,displayName,childFolderCount`,
            prefix: fullName,
          });
        }
      }

      const nextLink = res.data?.['@odata.nextLink'];
      if (typeof nextLink === 'string' && nextLink.length > 0 && pagesFetched + queue.length < MAX_GRAPH_PAGES) {
        queue.unshift({ url: nextLink, prefix: next.prefix });
      }
    }

    return folders.sort((a, b) => a.sortOrder - b.sortOrder);
  }

  async sendMime(args: { accessToken: string; rawRfc822: string }): Promise<void> {
    const res = await providerOAuthJsonRequest<Record<string, unknown>>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me/sendMail',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.accessToken}`,
          'content-type': 'text/plain',
        },
        body: Buffer.from(Buffer.from(args.rawRfc822, 'utf8').toString('base64'), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft Outlook access token expired');
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SEND_FAILED', 503, `Microsoft Graph sendMail failed (HTTP ${res.status})`);
    }
  }
}
