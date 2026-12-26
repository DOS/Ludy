// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): SSRF-locked Gmail, Microsoft Graph (Outlook 365), and local Sandbox mailbox adapters.
//
// Security invariants:
// - Every outbound HTTP call goes strictly through `@ludy/kernel-runtime` `guardedRequest` with `httpsOnly: true`,
//   zero redirects, DNS-pinned public IP verification, and exact provider hostname allowlist.
// - OAuth access/refresh tokens are validated via Zod, sealed through CredentialBroker with `(orgId, provider, email)`
//   AAD binding, and NEVER logged or returned in API responses or errors.
// - RFC 2822 headers strip CR/LF to prevent email header injection.
// - Local Sandbox adapter requires zero external network or credentials so `docker compose up` works end-to-end.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { RepMailboxProvider } from '@ludy/kernel-contract';
import { DomainError, guardedRequest, type CredentialBinding, type EgressOptions } from '@ludy/kernel-runtime';

export const GMAIL_OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

export const OUTLOOK_OAUTH_SCOPES = [
  'offline_access',
  'openid',
  'profile',
  'email',
  'User.Read',
  'Mail.Read',
  'Mail.Send',
] as const;

export const REP_MAILBOX_ALLOWED_HOSTS: Readonly<Record<RepMailboxProvider, ReadonlySet<string>>> = {
  gmail: new Set(['oauth2.googleapis.com', 'gmail.googleapis.com']),
  outlook: new Set(['login.microsoftonline.com', 'graph.microsoft.com']),
};

const TENANT_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const zRepMailboxSecret = z.strictObject({
  accessToken: z.string().min(1).max(16_384),
  refreshToken: z.string().min(1).max(16_384).nullable(),
  scopes: z.array(z.string().max(256)).max(32),
  expiresAt: z.iso.datetime().nullable(),
});
export type RepMailboxSecret = z.infer<typeof zRepMailboxSecret>;

export interface RepMailboxProviderEnvConfig {
  gmail: { clientId: string; clientSecret: string } | null;
  outlook: { clientId: string; clientSecret: string; tenant: string } | null;
  sandboxAvailable: boolean;
}

export interface RepMailboxExchangeResult {
  mailboxEmail: string;
  displayName: string;
  scopes: string[];
  expiresAt: string | null;
  secret: RepMailboxSecret;
}

export interface RepMailboxNormalizedMessage {
  providerMessageId: string;
  threadId: string;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  subject: string;
  bodyHtml: string | null;
  bodyText: string | null;
  sentAt: string;
}

export interface RepMailboxSyncResult {
  messages: RepMailboxNormalizedMessage[];
  nextCursor: string | null;
}

export interface RepMailboxSendResult {
  providerMessageId: string;
  threadId: string;
}

export interface RepMailboxAdapter {
  readonly provider: RepMailboxProvider;
  authorizeUrl(args: { state: string; redirectUri: string; codeChallenge: string }): string;
  exchangeCode(args: { code: string; redirectUri: string; codeVerifier: string }): Promise<RepMailboxExchangeResult>;
  refreshToken(refreshToken: string): Promise<RepMailboxSecret>;
  revokeToken(token: string): Promise<void>;
  syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
    sampleContacts?: ReadonlyArray<{ name: string; email: string }>;
  }): Promise<RepMailboxSyncResult>;
  sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
  }): Promise<RepMailboxSendResult>;
}

export type RepMailboxRequestFn = typeof guardedRequest;

export function repMailboxBinding(orgId: string, provider: RepMailboxProvider, mailboxEmail: string): CredentialBinding {
  return {
    orgId,
    provider: repMailboxOAuthProviderOf(provider),
    externalAccountId: mailboxEmail.trim().toLowerCase(),
  };
}

export function repMailboxRedirectUri(publicOrAppUrl: string, provider: RepMailboxProvider): string {
  return `${publicOrAppUrl.replace(/\/$/, '')}/crm/mailbox/oauth/${provider}/callback`;
}

export function repMailboxOAuthProviderOf(provider: RepMailboxProvider): 'rep_mailbox_gmail' | 'rep_mailbox_outlook' {
  return provider === 'gmail' ? 'rep_mailbox_gmail' : 'rep_mailbox_outlook';
}

export function repMailboxConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RepMailboxProviderEnvConfig {
  const gmailId = env.CRM_GMAIL_CLIENT_ID?.trim() || '';
  const gmailSecret = env.CRM_GMAIL_CLIENT_SECRET?.trim() || '';
  const outlookId = env.CRM_OUTLOOK_CLIENT_ID?.trim() || '';
  const outlookSecret = env.CRM_OUTLOOK_CLIENT_SECRET?.trim() || '';
  const outlookTenantRaw = env.CRM_OUTLOOK_TENANT?.trim() || 'common';
  const outlookTenant = TENANT_SEGMENT_RE.test(outlookTenantRaw) ? outlookTenantRaw : 'common';

  const gmail = gmailId && gmailSecret ? { clientId: gmailId, clientSecret: gmailSecret } : null;
  const outlook = outlookId && outlookSecret ? { clientId: outlookId, clientSecret: outlookSecret, tenant: outlookTenant } : null;

  const explicitSandbox = env.CRM_MAILBOX_SANDBOX?.trim().toLowerCase();
  const isProd = env.NODE_ENV === 'production';
  const sandboxAvailable =
    explicitSandbox === 'true'
      ? true
      : explicitSandbox === 'false'
        ? false
        : !isProd;

  return { gmail, outlook, sandboxAvailable };
}

/** Validates that a target URL is strictly HTTPS on an exact allowlisted official provider host. */
export function assertAllowedMailboxUrl(provider: RepMailboxProvider, rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DomainError('MAILBOX_URL_INVALID', 400, 'Provider URL is invalid');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new DomainError('MAILBOX_HOST_BLOCKED', 400, 'Provider URL must use standard HTTPS');
  }
  if (!REP_MAILBOX_ALLOWED_HOSTS[provider].has(host)) {
    throw new DomainError('MAILBOX_HOST_BLOCKED', 400, `Provider host ${host} is not allowlisted`);
  }
  return parsed;
}

const MAX_PROVIDER_BYTES = 1_500_000;
const PROVIDER_TIMEOUT_MS = 15_000;

async function providerJsonRequest<T>(
  provider: RepMailboxProvider,
  rawUrl: string,
  req: { method: 'GET' | 'POST'; headers?: Readonly<Record<string, string>>; body?: Buffer },
  requestFn: RepMailboxRequestFn = guardedRequest,
  egressOverrides?: Partial<EgressOptions>,
): Promise<{ status: number; data: T | null }> {
  const url = assertAllowedMailboxUrl(provider, rawUrl);
  const allowed = REP_MAILBOX_ALLOWED_HOSTS[provider];
  const res = await requestFn(
    url.toString(),
    req,
    {
      timeoutMs: PROVIDER_TIMEOUT_MS,
      maxBytes: MAX_PROVIDER_BYTES,
      overLimit: 'fail',
      httpsOnly: true,
      maxRedirects: 0,
      hostAllowed: (host) => allowed.has(host.toLowerCase()),
      userAgent: 'Ludy-CRM-Mailbox/1',
      ...egressOverrides,
    },
  );
  if (res.body.length === 0) return { status: res.status, data: null };
  try {
    return { status: res.status, data: JSON.parse(res.body.toString('utf8')) as T };
  } catch {
    return { status: res.status, data: null };
  }
}

export function sanitizeHeaderValue(value: string): string {
  return value.replaceAll('\0', ' ').replace(/[\r\n]+/g, ' ').trim();
}

export function extractBareEmail(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const bracketMatch = /<([^<>\s]+@[^<>\s]+)>/.exec(headerValue);
  const candidate = (bracketMatch?.[1] ?? headerValue).trim().toLowerCase();
  const tokenMatch = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.exec(candidate);
  return tokenMatch ? tokenMatch[0].toLowerCase() : null;
}

export function extractEmailList(headerValue: string | null | undefined): string[] {
  if (!headerValue) return [];
  const matches = headerValue.match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) ?? [];
  return [...new Set(matches.map((m) => m.toLowerCase()))].slice(0, 50);
}

function decodeBase64UrlUtf8(raw: string | undefined): string {
  if (!raw) return '';
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

function extractGmailBodies(part: GmailPart | undefined): { html: string | null; text: string | null } {
  if (!part) return { html: null, text: null };
  let html: string | null = null;
  let text: string | null = null;

  const visit = (node: GmailPart) => {
    if (node.mimeType === 'text/plain' && node.body?.data && text === null) {
      text = decodeBase64UrlUtf8(node.body.data);
    } else if (node.mimeType === 'text/html' && node.body?.data && html === null) {
      html = decodeBase64UrlUtf8(node.body.data);
    }
    if (Array.isArray(node.parts)) {
      for (const child of node.parts) visit(child);
    }
  };
  visit(part);
  return { html, text };
}

export class GmailMailboxAdapter implements RepMailboxAdapter {
  readonly provider: RepMailboxProvider = 'gmail';
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly requestFn: RepMailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    requestFn?: RepMailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: { state: string; redirectUri: string; codeChallenge: string }): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      scope: GMAIL_OAUTH_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeCode(args: { code: string; redirectUri: string; codeVerifier: string }): Promise<RepMailboxExchangeResult> {
    const form = new URLSearchParams({
      code: args.code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: args.codeVerifier,
    });
    const tokenRes = await providerJsonRequest<{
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
    );
    if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.data?.access_token) {
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 502, 'Không thể trao đổi mã xác thực với Google Gmail');
    }

    const profileRes = await providerJsonRequest<{ emailAddress?: string }>(
      'gmail',
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
    );
    const email = extractBareEmail(profileRes.data?.emailAddress);
    if (profileRes.status < 200 || profileRes.status >= 300 || !email) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 502, 'Không thể đọc địa chỉ Gmail của tài khoản vừa kết nối');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? GMAIL_OAUTH_SCOPES.join(' ')).split(/\s+/).filter(Boolean).slice(0, 20);

    return {
      mailboxEmail: email,
      displayName: email,
      scopes,
      expiresAt,
      secret: zRepMailboxSecret.parse({
        accessToken: tokenRes.data.access_token,
        refreshToken: tokenRes.data.refresh_token ?? null,
        scopes,
        expiresAt,
      }),
    };
  }

  async refreshToken(refreshToken: string): Promise<RepMailboxSecret> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await providerJsonRequest<{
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
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      throw new DomainError('OAUTH_REFRESH_FAILED', res.status === 400 || res.status === 401 ? 401 : 502, 'Gmail token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? GMAIL_OAUTH_SCOPES.join(' ')).split(/\s+/).filter(Boolean).slice(0, 20);
    return zRepMailboxSecret.parse({
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token ?? refreshToken,
      scopes,
      expiresAt,
    });
  }

  async revokeToken(token: string): Promise<void> {
    const form = new URLSearchParams({ token });
    await providerJsonRequest(
      'gmail',
      'https://oauth2.googleapis.com/revoke',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: Buffer.from(form.toString(), 'utf8'),
      },
      this.requestFn,
      this.egressOverrides,
    ).catch(() => undefined);
  }

  async syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
  }): Promise<RepMailboxSyncResult> {
    const authHeader = { authorization: `Bearer ${args.accessToken}` };
    const messageIds = new Set<string>();
    let nextCursor = args.cursor;

    if (args.cursor && /^\d{1,32}$/.test(args.cursor)) {
      const histRes = await providerJsonRequest<{
        historyId?: string;
        history?: Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>;
      }>(
        'gmail',
        `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(args.cursor)}&historyTypes=messageAdded&maxResults=25`,
        { method: 'GET', headers: authHeader },
        this.requestFn,
        this.egressOverrides,
      );
      if (histRes.status === 200 && histRes.data) {
        if (histRes.data.historyId) nextCursor = histRes.data.historyId;
        for (const h of histRes.data.history ?? []) {
          for (const added of h.messagesAdded ?? []) {
            if (added.message?.id) messageIds.add(added.message.id);
          }
        }
      } else if (histRes.status === 404) {
        nextCursor = null;
      } else if (histRes.status === 401) {
        throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      } else {
        throw new DomainError('MAILBOX_SYNC_FAILED', 502, `Gmail history sync failed (HTTP ${histRes.status})`);
      }
    }

    if (!nextCursor) {
      const profileRes = await providerJsonRequest<{ historyId?: string }>(
        'gmail',
        'https://gmail.googleapis.com/gmail/v1/users/me/profile',
        { method: 'GET', headers: authHeader },
        this.requestFn,
        this.egressOverrides,
      );
      if (profileRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      if (profileRes.data?.historyId) nextCursor = profileRes.data.historyId;

      const listRes = await providerJsonRequest<{ messages?: Array<{ id?: string }> }>(
        'gmail',
        'https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20',
        { method: 'GET', headers: authHeader },
        this.requestFn,
        this.egressOverrides,
      );
      for (const m of listRes.data?.messages ?? []) {
        if (m.id) messageIds.add(m.id);
      }
    }

    const ownEmail = args.mailboxEmail.trim().toLowerCase();
    const out: RepMailboxNormalizedMessage[] = [];
    for (const id of [...messageIds].slice(0, 20)) {
      const detailRes = await providerJsonRequest<{
        id?: string;
        threadId?: string;
        internalDate?: string;
        snippet?: string;
        payload?: GmailPart & { headers?: Array<{ name?: string; value?: string }> };
      }>(
        'gmail',
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`,
        { method: 'GET', headers: authHeader },
        this.requestFn,
        this.egressOverrides,
      );
      const d = detailRes.data;
      if (detailRes.status !== 200 || !d?.id || !d.threadId) continue;

      const header = (name: string): string =>
        d.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
      const fromEmail = extractBareEmail(header('from'));
      const toEmails = extractEmailList([header('to'), header('cc')].filter(Boolean).join(', '));
      if (!fromEmail || toEmails.length === 0) continue;

      const direction: 'inbound' | 'outbound' = fromEmail === ownEmail ? 'outbound' : 'inbound';
      const bodies = extractGmailBodies(d.payload);
      const sentMs = d.internalDate ? Number(d.internalDate) : Date.now();
      const sentAt = Number.isFinite(sentMs) ? new Date(sentMs).toISOString() : new Date().toISOString();

      out.push({
        providerMessageId: d.id,
        threadId: d.threadId,
        direction,
        fromEmail,
        toEmails,
        subject: header('subject') || '',
        bodyHtml: bodies.html,
        bodyText: bodies.text ?? d.snippet ?? '',
        sentAt,
      });
    }

    return { messages: out, nextCursor };
  }

  async sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
  }): Promise<RepMailboxSendResult> {
    const safeFrom = sanitizeHeaderValue(args.fromEmail);
    const safeTo = sanitizeHeaderValue(args.toEmail);
    const safeSubject = sanitizeHeaderValue(args.subject);
    const rfc2822 = [
      `From: ${safeFrom}`,
      `To: ${safeTo}`,
      `Subject: =?UTF-8?B?${Buffer.from(safeSubject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      args.bodyText,
    ].join('\r\n');
    const raw = Buffer.from(rfc2822, 'utf8').toString('base64url');
    const payload: Record<string, string> = { raw };
    if (args.threadId && !args.threadId.startsWith('ludy-thread-')) {
      payload.threadId = args.threadId;
    }

    const res = await providerJsonRequest<{ id?: string; threadId?: string }>(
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
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.id) {
      throw new DomainError('MAILBOX_SEND_FAILED', res.status === 401 ? 401 : 502, `Gmail send failed (HTTP ${res.status})`);
    }
    return {
      providerMessageId: res.data.id,
      threadId: res.data.threadId ?? args.threadId,
    };
  }
}

export class OutlookMailboxAdapter implements RepMailboxAdapter {
  readonly provider: RepMailboxProvider = 'outlook';
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tenant: string;
  private readonly requestFn: RepMailboxRequestFn;
  private readonly egressOverrides: Partial<EgressOptions> | undefined;

  constructor(opts: {
    clientId: string;
    clientSecret: string;
    tenant?: string;
    requestFn?: RepMailboxRequestFn;
    egressOverrides?: Partial<EgressOptions>;
  }) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.tenant = opts.tenant && TENANT_SEGMENT_RE.test(opts.tenant) ? opts.tenant : 'common';
    this.requestFn = opts.requestFn ?? guardedRequest;
    this.egressOverrides = opts.egressOverrides;
  }

  authorizeUrl(args: { state: string; redirectUri: string; codeChallenge: string }): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: args.redirectUri,
      response_type: 'code',
      response_mode: 'query',
      scope: OUTLOOK_OAUTH_SCOPES.join(' '),
      state: args.state,
      code_challenge: args.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  async exchangeCode(args: { code: string; redirectUri: string; codeVerifier: string }): Promise<RepMailboxExchangeResult> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: args.codeVerifier,
      scope: OUTLOOK_OAUTH_SCOPES.join(' '),
    });
    const tokenRes = await providerJsonRequest<{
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
    );
    if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.data?.access_token) {
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 502, 'Không thể trao đổi mã xác thực với Microsoft 365');
    }

    const meRes = await providerJsonRequest<{ mail?: string; userPrincipalName?: string; displayName?: string }>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName',
      {
        method: 'GET',
        headers: { authorization: `Bearer ${tokenRes.data.access_token}` },
      },
      this.requestFn,
      this.egressOverrides,
    );
    const email = extractBareEmail(meRes.data?.mail ?? meRes.data?.userPrincipalName);
    if (meRes.status < 200 || meRes.status >= 300 || !email) {
      throw new DomainError('MAILBOX_PROFILE_FAILED', 502, 'Không thể đọc địa chỉ Microsoft 365 của tài khoản vừa kết nối');
    }

    const expiresAt = tokenRes.data.expires_in
      ? new Date(Date.now() + Math.max(60, tokenRes.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (tokenRes.data.scope ?? OUTLOOK_OAUTH_SCOPES.join(' ')).split(/\s+/).filter(Boolean).slice(0, 20);
    return {
      mailboxEmail: email,
      displayName: meRes.data?.displayName?.trim() || email,
      scopes,
      expiresAt,
      secret: zRepMailboxSecret.parse({
        accessToken: tokenRes.data.access_token,
        refreshToken: tokenRes.data.refresh_token ?? null,
        scopes,
        expiresAt,
      }),
    };
  }

  async refreshToken(refreshToken: string): Promise<RepMailboxSecret> {
    const form = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: OUTLOOK_OAUTH_SCOPES.join(' '),
    });
    const res = await providerJsonRequest<{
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
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      throw new DomainError('OAUTH_REFRESH_FAILED', res.status === 400 || res.status === 401 ? 401 : 502, 'Microsoft 365 token refresh failed');
    }
    const expiresAt = res.data.expires_in
      ? new Date(Date.now() + Math.max(60, res.data.expires_in) * 1000).toISOString()
      : null;
    const scopes = (res.data.scope ?? OUTLOOK_OAUTH_SCOPES.join(' ')).split(/\s+/).filter(Boolean).slice(0, 20);
    return zRepMailboxSecret.parse({
      accessToken: res.data.access_token,
      refreshToken: res.data.refresh_token ?? refreshToken,
      scopes,
      expiresAt,
    });
  }

  async revokeToken(_accessToken: string): Promise<void> {
    // Microsoft Graph has no app-scoped OAuth token revoke endpoint; /v1.0/me/revokeSignInSessions
    // would sign the user out of all Microsoft 365 apps across devices. Local disconnect drops
    // the sealed credential envelope immediately.
  }

  async syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
  }): Promise<RepMailboxSyncResult> {
    const defaultDeltaUrl =
      'https://graph.microsoft.com/v1.0/me/messages/delta?$top=20&$select=id,conversationId,from,toRecipients,subject,body,bodyPreview,receivedDateTime,sentDateTime';
    let targetUrl = defaultDeltaUrl;
    if (args.cursor && args.cursor.startsWith('https://graph.microsoft.com/')) {
      const parsedCursor = assertAllowedMailboxUrl('outlook', args.cursor);
      if (parsedCursor.pathname === '/v1.0/me/messages/delta') {
        targetUrl = parsedCursor.toString();
      }
    }

    type GraphDeltaBody = {
      value?: Array<{
        id?: string;
        conversationId?: string;
        from?: { emailAddress?: { address?: string } };
        toRecipients?: Array<{ emailAddress?: { address?: string } }>;
        subject?: string;
        body?: { contentType?: string; content?: string };
        bodyPreview?: string;
        receivedDateTime?: string;
        sentDateTime?: string;
      }>;
      '@odata.deltaLink'?: string;
      '@odata.nextLink'?: string;
    };

    const fetchDelta = (url: string) =>
      providerJsonRequest<GraphDeltaBody>(
        'outlook',
        url,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${args.accessToken}` },
        },
        this.requestFn,
        this.egressOverrides,
      );

    let res = await fetchDelta(targetUrl);
    if (res.status === 410 && targetUrl !== defaultDeltaUrl) {
      res = await fetchDelta(defaultDeltaUrl);
    }
    if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft 365 access token expired');
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new DomainError('MAILBOX_SYNC_FAILED', 502, `Microsoft Graph sync failed (HTTP ${res.status})`);
    }

    const ownEmail = args.mailboxEmail.trim().toLowerCase();
    const out: RepMailboxNormalizedMessage[] = [];
    for (const m of (res.data.value ?? []).slice(0, 25)) {
      if (!m.id) continue;
      const fromEmail = extractBareEmail(m.from?.emailAddress?.address);
      const toEmails = (m.toRecipients ?? [])
        .map((r) => extractBareEmail(r.emailAddress?.address))
        .filter((e): e is string => e !== null);
      if (!fromEmail || toEmails.length === 0) continue;

      const direction: 'inbound' | 'outbound' = fromEmail === ownEmail ? 'outbound' : 'inbound';
      const isHtml = m.body?.contentType?.toLowerCase() === 'html';
      const rawContent = m.body?.content ?? m.bodyPreview ?? '';
      const sentAtRaw = m.sentDateTime ?? m.receivedDateTime ?? new Date().toISOString();
      const sentAt = Number.isNaN(Date.parse(sentAtRaw)) ? new Date().toISOString() : new Date(sentAtRaw).toISOString();

      out.push({
        providerMessageId: m.id,
        threadId: m.conversationId || m.id,
        direction,
        fromEmail,
        toEmails,
        subject: m.subject ?? '',
        bodyHtml: isHtml ? rawContent : null,
        bodyText: isHtml ? null : rawContent,
        sentAt,
      });
    }

    const rawNext = res.data['@odata.deltaLink'] ?? res.data['@odata.nextLink'] ?? args.cursor;
    let nextCursor: string | null = null;
    if (rawNext && rawNext.length <= 4096) {
      try {
        nextCursor = assertAllowedMailboxUrl('outlook', rawNext).toString();
      } catch {
        nextCursor = null;
      }
    }
    return { messages: out, nextCursor };
  }

  async sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
  }): Promise<RepMailboxSendResult> {
    const res = await providerJsonRequest<Record<string, unknown>>(
      'outlook',
      'https://graph.microsoft.com/v1.0/me/sendMail',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${args.accessToken}`,
          'content-type': 'application/json',
        },
        body: Buffer.from(
          JSON.stringify({
            message: {
              subject: sanitizeHeaderValue(args.subject),
              body: { contentType: 'Text', content: args.bodyText },
              toRecipients: [{ emailAddress: { address: sanitizeHeaderValue(args.toEmail) } }],
            },
            saveToSentItems: true,
          }),
          'utf8',
        ),
      },
      this.requestFn,
      this.egressOverrides,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SEND_FAILED', res.status === 401 ? 401 : 502, `Microsoft Graph sendMail failed (HTTP ${res.status})`);
    }
    return {
      providerMessageId: `outlook-sent-${randomUUID()}`,
      threadId: args.threadId,
    };
  }
}

/** Local zero-network sandbox adapter so `docker compose up` works end-to-end without Google/Microsoft credentials. */
export class SandboxMailboxAdapter implements RepMailboxAdapter {
  readonly provider: RepMailboxProvider;

  constructor(provider: RepMailboxProvider) {
    this.provider = provider;
  }

  authorizeUrl(): string {
    throw new DomainError('SANDBOX_ONLY', 400, 'Chế độ sandbox không dùng chuyển hướng OAuth ngoài');
  }

  async exchangeCode(): Promise<RepMailboxExchangeResult> {
    throw new DomainError('SANDBOX_ONLY', 400, 'Chế độ sandbox không trao đổi mã OAuth ngoài');
  }

  async refreshToken(): Promise<RepMailboxSecret> {
    return { accessToken: 'sandbox-token', refreshToken: null, scopes: ['sandbox'], expiresAt: null };
  }

  async revokeToken(): Promise<void> {
    // No external network call in sandbox mode.
  }

  async syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
    sampleContacts?: ReadonlyArray<{ name: string; email: string }>;
  }): Promise<RepMailboxSyncResult> {
    if (args.cursor?.startsWith('sandbox:v1:')) {
      return { messages: [], nextCursor: args.cursor };
    }
    const contacts = (args.sampleContacts ?? []).slice(0, 3);
    const now = Date.now();
    const messages: RepMailboxNormalizedMessage[] = contacts.map((c, idx) => ({
      providerMessageId: `sandbox-${this.provider}-in-${idx + 1}-${c.email}`,
      threadId: `sandbox-thread-${this.provider}-${c.email}`,
      direction: 'inbound',
      fromEmail: c.email,
      toEmails: [args.mailboxEmail],
      subject: `Trao đổi báo giá cùng ${c.name}`,
      bodyHtml: `<p>Chào anh/chị,</p><p>Bên mình đã xem báo giá sơ bộ. Nhờ anh/chị gửi lại lịch gọi xác nhận chi tiết vào thứ Năm tuần này nhé.</p>`,
      bodyText: null,
      sentAt: new Date(now - (idx + 1) * 3_600_000).toISOString(),
    }));
    return {
      messages,
      nextCursor: `sandbox:v1:${messages.length}`,
    };
  }

  async sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
  }): Promise<RepMailboxSendResult> {
    return {
      providerMessageId: `sandbox-${this.provider}-sent-${randomUUID()}`,
      threadId: args.threadId,
    };
  }
}

export function createRepMailboxAdapters(
  config: RepMailboxProviderEnvConfig = repMailboxConfigFromEnv(),
  opts?: { requestFn?: RepMailboxRequestFn; egressOverrides?: Partial<EgressOptions> },
): Partial<Record<RepMailboxProvider, RepMailboxAdapter>> {
  const out: Partial<Record<RepMailboxProvider, RepMailboxAdapter>> = {};
  if (config.gmail) {
    out.gmail = new GmailMailboxAdapter({
      clientId: config.gmail.clientId,
      clientSecret: config.gmail.clientSecret,
      ...(opts?.requestFn ? { requestFn: opts.requestFn } : {}),
      ...(opts?.egressOverrides ? { egressOverrides: opts.egressOverrides } : {}),
    });
  }
  if (config.outlook) {
    out.outlook = new OutlookMailboxAdapter({
      clientId: config.outlook.clientId,
      clientSecret: config.outlook.clientSecret,
      tenant: config.outlook.tenant,
      ...(opts?.requestFn ? { requestFn: opts.requestFn } : {}),
      ...(opts?.egressOverrides ? { egressOverrides: opts.egressOverrides } : {}),
    });
  }
  return out;
}
