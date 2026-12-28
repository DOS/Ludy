// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Gmail OAuth 2.0 PKCE connector (#13414, ADR-0071).
// All outbound calls go strictly through @ludy/kernel-runtime guardedRequest on official Google hosts.
import { DomainError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import {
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
  type WebmailRawSendResult,
  type WebmailRevokeResult,
} from './webmail-types.ts';

export const LUDY_MAIL_GMAIL_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

const GMAIL_SYSTEM_FOLDER_MAP: Readonly<Record<string, { kind: WebmailFolderKind; name: string; sortOrder: number }>> = {
  INBOX: { kind: 'inbox', name: 'Inbox', sortOrder: 10 },
  SENT: { kind: 'sent', name: 'Sent', sortOrder: 20 },
  DRAFT: { kind: 'drafts', name: 'Drafts', sortOrder: 30 },
  SPAM: { kind: 'spam', name: 'Spam', sortOrder: 50 },
  TRASH: { kind: 'trash', name: 'Trash', sortOrder: 60 },
};

const GMAIL_IGNORED_LABELS = new Set([
  'CHAT',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]);

export class LudyMailGmailConnector {
  readonly provider = 'gmail' as const;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly requestFn: MailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    requestFn?: MailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: WebmailOAuthAuthorizeArgs): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      scope: LUDY_MAIL_GMAIL_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeCode(args: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<WebmailOAuthExchangeResult> {
    const form = new URLSearchParams({
      code: args.code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: args.codeVerifier,
    });
    const tokenRes = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    }>(
      'gmail',
      'https://oauth2.googleapis.com/token',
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
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Failed to exchange Google Gmail OAuth authorization code');
    }

    const rawScope = typeof tokenRes.data.scope === 'string' ? tokenRes.data.scope.trim() : '';
    const granted = new Set(rawScope ? rawScope.split(/\s+/).filter(Boolean) : []);
    const hasFull = granted.has('https://mail.google.com/');
    const hasModify = hasFull || granted.has('https://www.googleapis.com/auth/gmail.modify');
    const hasSend = hasFull || granted.has('https://www.googleapis.com/auth/gmail.send');
    if (!hasModify || !hasSend) {
      throw new DomainError(
        'MAILBOX_SCOPE_MISSING',
        422,
        'Gmail mailbox requires gmail.modify and gmail.send permissions',
      );
    }

    const profileRes = await providerOAuthJsonRequest<{ emailAddress?: string }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    const emailAddress = extractBareEmail(profileRes.data?.emailAddress);
    if (profileRes.status < 200 || profileRes.status >= 300 || !emailAddress) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Failed to read connected Gmail profile');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? LUDY_MAIL_GMAIL_SCOPES.join(' '))
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 32);

    return {
      emailAddress,
      displayName: emailAddress,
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
    });
    const res = await providerOAuthJsonRequest<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
    }>(
      'gmail',
      'https://oauth2.googleapis.com/token',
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
      throw new DomainError('OAUTH_REFRESH_FAILED', revoked ? 401 : 503, 'Gmail token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? LUDY_MAIL_GMAIL_SCOPES.join(' '))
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

  async revokeToken(token: string): Promise<WebmailRevokeResult> {
    const form = new URLSearchParams({ token });
    let res: { status: number; data: Record<string, unknown> | null };
    try {
      res = await providerOAuthJsonRequest<Record<string, unknown>>(
        'gmail',
        'https://oauth2.googleapis.com/revoke',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: Buffer.from(form.toString(), 'utf8'),
        },
        this.requestFn,
        this.egressOverrides,
        'Ludy-Mail/1',
      );
    } catch {
      return { revoked: false, permanent: false, reason: 'network_error' };
    }
    if (res.status >= 200 && res.status < 300) return { revoked: true };
    if (res.status === 400) return { revoked: false, permanent: true, reason: 'already_invalid' };
    return { revoked: false, permanent: false, reason: `http_${res.status}` };
  }

  async listFolders(accessToken: string): Promise<WebmailFolderSummary[]> {
    const res = await providerOAuthJsonRequest<{
      labels?: Array<{ id?: string; name?: string; type?: string }>;
    }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/labels',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail label list failed (HTTP ${res.status})`);
    }
    const folders: WebmailFolderSummary[] = [
      { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
    ];
    let customSort = 100;
    for (const label of res.data?.labels ?? []) {
      if (!label.id || !label.name || GMAIL_IGNORED_LABELS.has(label.id)) continue;
      const sys = GMAIL_SYSTEM_FOLDER_MAP[label.id];
      if (sys) {
        folders.push({
          providerFolderId: label.id,
          name: sys.name,
          kind: sys.kind,
          sortOrder: sys.sortOrder,
        });
      } else if (label.type === 'user') {
        folders.push({
          providerFolderId: label.id,
          name: label.name.slice(0, 200),
          kind: 'custom',
          sortOrder: customSort,
        });
        customSort += 1;
      }
    }
    return folders.sort((a, b) => a.sortOrder - b.sortOrder);
  }

  async sendRaw(args: {
    accessToken: string;
    rawRfc822: string;
    providerThreadId?: string | null;
  }): Promise<WebmailRawSendResult> {
    const payload: Record<string, string> = {
      raw: Buffer.from(args.rawRfc822, 'utf8').toString('base64url'),
    };
    if (args.providerThreadId) {
      payload.threadId = args.providerThreadId;
    }
    const res = await providerOAuthJsonRequest<{ id?: string; threadId?: string }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.accessToken}`,
          'content-type': 'application/json',
        },
        body: Buffer.from(JSON.stringify(payload), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
      'Ludy-Mail/1',
    );
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
    if (res.status < 200 || res.status >= 300 || !res.data?.id) {
      throw new DomainError('MAILBOX_SEND_FAILED', 503, `Gmail send failed (HTTP ${res.status})`);
    }
    return {
      providerMessageId: res.data.id,
      providerThreadId: res.data.threadId ?? args.providerThreadId ?? null,
    };
  }
}
