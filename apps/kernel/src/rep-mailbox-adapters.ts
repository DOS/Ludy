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
import { isLocalUrl } from './config.ts';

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
  'Mail.ReadWrite',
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
  bccEmails?: string[];
  recipientsTruncated?: boolean;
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

export type RepMailboxRevokeResult =
  | { revoked: true }
  | { revoked: false; permanent: true; reason: string }
  | { revoked: false; permanent: false; reason: string };

export interface RepMailboxAdapter {
  readonly provider: RepMailboxProvider;
  authorizeUrl(args: { state: string; redirectUri: string; codeChallenge: string }): string;
  exchangeCode(args: { code: string; redirectUri: string; codeVerifier: string }): Promise<RepMailboxExchangeResult>;
  refreshToken(refreshToken: string): Promise<RepMailboxSecret>;
  revokeMailboxToken(token: string): Promise<RepMailboxRevokeResult>;
  syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
    lastSyncedAt?: string | null;
    sampleContacts?: ReadonlyArray<{ name: string; email: string }>;
  }): Promise<RepMailboxSyncResult>;
  sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
    replyToProviderMessageId?: string | null;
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

  const publicUrl = env.PUBLIC_URL?.trim();
  const appUrl = env.APP_URL?.trim();
  const isPublicDeployment =
    (publicUrl !== undefined && publicUrl !== '' && !isLocalUrl(publicUrl))
    || (appUrl !== undefined && appUrl !== '' && !isLocalUrl(appUrl));

  const explicitSandbox = env.CRM_MAILBOX_SANDBOX?.trim().toLowerCase();
  const isProd = env.NODE_ENV === 'production';
  const sandboxAvailable = isPublicDeployment
    ? false
    : explicitSandbox === 'true'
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
const MAX_SYNC_MESSAGES = 50;
const MAX_HISTORY_PAGES = 10;
export const INITIAL_SYNC_LOOKBACK_DAYS = 14;
const MAX_ADAPTER_SUBJECT_CHARS = 500;
const MAX_ADAPTER_BODY_CHARS = 100_000;
const GMAIL_EXCLUDED_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

function boundText(raw: string | null | undefined, maxChars: number): string {
  if (!raw) return '';
  return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
}

function boundNullableText(raw: string | null | undefined, maxChars: number): string | null {
  if (raw === null || raw === undefined) return null;
  return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
}

function isEgressSizeLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return msg.includes('maxbytes') || msg.includes('max_bytes') || msg.includes('too large') || msg.includes('size limit') || msg.includes('byte limit') || msg.includes('exceeded');
}

async function providerJsonRequest<T>(
  provider: RepMailboxProvider,
  rawUrl: string,
  req: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; headers?: Readonly<Record<string, string>>; body?: Buffer },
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
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

/**
 * Linear-time RFC 5322 quote & comment stripper: replaces quoted display names (`"..."`) and
 * parenthesized comments (`(...)`) with spaces so spoofed angle-addresses inside display names
 * (e.g. `"Client <ceo@customer.example>" <attacker@evil.example>`) are never mistaken for real mailboxes.
 */
function stripRfc5322QuotesAndComments(header: string): { stripped: string; unbalanced: boolean } {
  let out = '';
  let inQuote = false;
  let commentDepth = 0;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i]!;
    if (inQuote) {
      if (ch === '\\' && i + 1 < header.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuote = false;
        out += ' ';
      }
      continue;
    }
    if (commentDepth > 0) {
      if (ch === '\\' && i + 1 < header.length) {
        i += 1;
        continue;
      }
      if (ch === '(') commentDepth += 1;
      else if (ch === ')') {
        commentDepth -= 1;
        if (commentDepth === 0) out += ' ';
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      out += ' ';
    } else if (ch === '(') {
      commentDepth = 1;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return { stripped: out, unbalanced: inQuote || commentDepth > 0 };
}

const MAX_HEADER_PARSE_CHARS = 32_768;
const MAX_ADDR_SPEC_LEN = 254;
const LOCAL_PART_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const DOMAIN_PART_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function isLocalPartCharCode(code: number): boolean {
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
    return true;
  }
  switch (code) {
    case 33: // !
    case 35: // #
    case 36: // $
    case 37: // %
    case 38: // &
    case 39: // '
    case 42: // *
    case 43: // +
    case 45: // -
    case 46: // .
    case 47: // /
    case 61: // =
    case 63: // ?
    case 94: // ^
    case 95: // _
    case 96: // `
    case 123: // {
    case 124: // |
    case 125: // }
    case 126: // ~
      return true;
    default:
      return false;
  }
}

function isDomainCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 || // -
    code === 46 // .
  );
}

function validateAddrSpec(candidate: string): string | null {
  if (candidate.length < 3 || candidate.length > MAX_ADDR_SPEC_LEN) return null;
  const at = candidate.indexOf('@');
  if (at <= 0 || at !== candidate.lastIndexOf('@') || at >= candidate.length - 1) return null;
  const local = candidate.slice(0, at);
  const domain = candidate.slice(at + 1);
  if (!LOCAL_PART_RE.test(local) || !DOMAIN_PART_RE.test(domain)) return null;
  return candidate.toLowerCase();
}

function extractSingleMailbox(cleanedSegment: string): string | null {
  const seg = cleanedSegment.trim();
  if (!seg) return null;
  // Take the FINAL angle-addr in the segment (RFC 5322 mailbox form `display-name <addr-spec>`) in linear O(n) time.
  let close = seg.lastIndexOf('>');
  while (close > 0) {
    const open = seg.lastIndexOf('<', close - 1);
    if (open < 0) break;
    const innerLen = close - open - 1;
    if (innerLen >= 3 && innerLen <= MAX_ADDR_SPEC_LEN + 16) {
      const inner = seg.slice(open + 1, close).trim();
      if (!inner.includes('>')) {
        const valid = validateAddrSpec(inner);
        if (valid) return valid;
      }
    }
    close = seg.lastIndexOf('>', open - 1);
  }
  // Linear-time fallback for bare addr-spec without angle brackets: disjoint scans around each '@'.
  for (let at = seg.indexOf('@'); at !== -1; at = seg.indexOf('@', at + 1)) {
    let left = at - 1;
    while (left >= 0 && isLocalPartCharCode(seg.charCodeAt(left))) {
      left -= 1;
    }
    let right = at + 1;
    while (right < seg.length && isDomainCharCode(seg.charCodeAt(right))) {
      right += 1;
    }
    while (right > at + 1 && seg.charCodeAt(right - 1) === 46) {
      right -= 1;
    }
    const candidateLen = right - (left + 1);
    if (candidateLen >= 3 && candidateLen <= MAX_ADDR_SPEC_LEN) {
      const valid = validateAddrSpec(seg.slice(left + 1, right));
      if (valid) return valid;
    }
  }
  return null;
}

function countDistinctAddrSpecsInSegment(cleanedSegment: string): number {
  const found = new Set<string>();
  for (let at = cleanedSegment.indexOf('@'); at !== -1; at = cleanedSegment.indexOf('@', at + 1)) {
    let left = at - 1;
    while (left >= 0 && isLocalPartCharCode(cleanedSegment.charCodeAt(left))) {
      left -= 1;
    }
    let right = at + 1;
    while (right < cleanedSegment.length && isDomainCharCode(cleanedSegment.charCodeAt(right))) {
      right += 1;
    }
    while (right > at + 1 && cleanedSegment.charCodeAt(right - 1) === 46) {
      right -= 1;
    }
    const candidateLen = right - (left + 1);
    if (candidateLen >= 3 && candidateLen <= MAX_ADDR_SPEC_LEN) {
      const valid = validateAddrSpec(cleanedSegment.slice(left + 1, right));
      if (valid) {
        found.add(valid);
        if (found.size > 1) return found.size;
      }
    }
  }
  return found.size;
}

export function extractBareEmail(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const bounded = headerValue.length > MAX_HEADER_PARSE_CHARS ? headerValue.slice(0, MAX_HEADER_PARSE_CHARS) : headerValue;
  const { stripped } = stripRfc5322QuotesAndComments(bounded);
  const firstSegment = stripped.split(/[,;]/)[0] ?? stripped;
  return extractSingleMailbox(firstSegment);
}

export function extractEmailListWithTruncation(
  headerValue: string | ReadonlyArray<string> | null | undefined,
  maxRecipients = 200,
): { emails: string[]; truncated: boolean } {
  if (!headerValue) return { emails: [], truncated: false };
  const values = typeof headerValue === 'string' ? [headerValue] : headerValue;
  let truncated = false;
  let remainingBudget = MAX_HEADER_PARSE_CHARS;
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of values) {
    if (!raw) continue;
    let bounded: string;
    if (raw.length > remainingBudget) {
      truncated = true;
      bounded = remainingBudget > 0 ? raw.slice(0, remainingBudget) : '';
      remainingBudget = 0;
      if (!bounded) continue;
    } else {
      bounded = raw;
      remainingBudget -= raw.length;
    }
    const { stripped, unbalanced } = stripRfc5322QuotesAndComments(bounded);
    if (unbalanced) {
      truncated = true;
    }
    for (const segment of stripped.split(/[,;]/)) {
      const email = extractSingleMailbox(segment);
      if (email === null && segment.includes('@')) {
        // Unparseable address-like segment (e.g. quoted local-part `"hr.team"@blocked.example`, >254-char address,
        // or non-ASCII mailbox): fail closed so an excluded domain or address can never slip past the privacy fence.
        truncated = true;
      }
      if (countDistinctAddrSpecsInSegment(segment) > 1) {
        // Malformed segment containing multiple unquoted addr-specs without a comma/semicolon delimiter;
        // fail closed so a hidden excluded address can never slip past the privacy fence.
        truncated = true;
      }
      if (!email || seen.has(email)) continue;
      if (out.length >= maxRecipients) {
        truncated = true;
        break;
      }
      seen.add(email);
      out.push(email);
    }
  }
  return { emails: out, truncated };
}

export function extractEmailList(headerValue: string | null | undefined): string[] {
  return extractEmailListWithTruncation(headerValue).emails;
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
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Không thể trao đổi mã xác thực với Google Gmail');
    }

    // Google's granular OAuth consent allows users to untick gmail.send while leaving gmail.readonly ticked.
    // Enforce both required scopes before storing the mailbox connection so 2-way sync and reply send both work.
    if (typeof tokenRes.data.scope === 'string') {
      const grantedScopes = new Set(tokenRes.data.scope.trim().split(/\s+/).filter(Boolean));
      const hasFullMail = grantedScopes.has('https://mail.google.com/');
      const hasRead = hasFullMail || grantedScopes.has('https://www.googleapis.com/auth/gmail.readonly');
      const hasSend = hasFullMail || grantedScopes.has('https://www.googleapis.com/auth/gmail.send');
      if (!hasRead || !hasSend) {
        throw new DomainError(
          'MAILBOX_SCOPE_MISSING',
          422,
          'Vui lòng cấp đủ quyền đọc và gửi Gmail (gmail.readonly và gmail.send) để kết nối hộp thư bán hàng',
        );
      }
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
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Không thể đọc địa chỉ Gmail của tài khoản vừa kết nối');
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
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      // Only expire the user's mailbox on invalid_grant (revoked/expired user grant); treat invalid_client
      // or server errors as retryable 503 so an operator secret rotation never expires every rep's mailbox.
      const isUserGrantRevoked = res.data?.error === 'invalid_grant';
      throw new DomainError('OAUTH_REFRESH_FAILED', isUserGrantRevoked ? 401 : 503, 'Gmail token refresh failed');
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

  async revokeMailboxToken(token: string): Promise<RepMailboxRevokeResult> {
    const form = new URLSearchParams({ token });
    let res: { status: number; data: Record<string, unknown> | null };
    try {
      res = await providerJsonRequest<Record<string, unknown>>(
        'gmail',
        'https://oauth2.googleapis.com/revoke',
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: Buffer.from(form.toString(), 'utf8'),
        },
        this.requestFn,
        this.egressOverrides,
      );
    } catch {
      return { revoked: false, permanent: false, reason: 'network_error' };
    }
    if (res.status >= 200 && res.status < 300) {
      return { revoked: true };
    }
    // Google returns 400 (invalid_token) when the grant is already revoked or invalid.
    if (res.status === 400) {
      return { revoked: false, permanent: true, reason: 'already_invalid' };
    }
    return { revoked: false, permanent: false, reason: `http_${res.status}` };
  }

  async syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
    lastSyncedAt?: string | null;
  }): Promise<RepMailboxSyncResult> {
    const authHeader = { authorization: `Bearer ${args.accessToken}` };
    const seenIds = new Set<string>();
    const orderedIds: string[] = [];
    const addMessageId = (id: string | undefined) => {
      if (!id || seenIds.has(id)) return;
      seenIds.add(id);
      orderedIds.push(id);
    };

    const backfillCursorMatch = args.cursor
      ? /^backfill:(\d{1,32}):(\d{1,12}):([A-Za-z0-9._~+/=-]{1,1024})$/.exec(args.cursor)
      : null;
    const historyCursorMatch =
      !backfillCursorMatch && args.cursor ? /^(\d{1,32})(?::skip:(\d{1,6}))?$/.exec(args.cursor) : null;
    // Treat any unrecognized cursor (e.g. a leftover sandbox cursor after switching to live Gmail) as null
    // so Gmail performs a clean initial sync instead of silently returning zero messages forever.
    let nextCursor: string | null = backfillCursorMatch || historyCursorMatch ? args.cursor : null;
    let historyExpired = false;

    const runBackfillPage = async (
      targetHistoryId: string,
      afterEpochSec: number,
      pageToken?: string,
    ): Promise<string> => {
      const q = encodeURIComponent(`-in:drafts -in:spam -in:trash after:${afterEpochSec}`);
      const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const listRes = await providerJsonRequest<{ messages?: Array<{ id?: string }>; nextPageToken?: string }>(
        'gmail',
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${MAX_SYNC_MESSAGES}&q=${q}${pageParam}`,
        { method: 'GET', headers: authHeader },
        this.requestFn,
        this.egressOverrides,
      );
      if (listRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      if (listRes.status === 400 && pageToken) {
        // Stale or invalid saved backfill pageToken (for example after a pause mid-backfill): restart the
        // time-bounded backfill cleanly from page 1; ingestion deduplicates by provider_message_id.
        return runBackfillPage(targetHistoryId, afterEpochSec);
      }
      if (listRes.status < 200 || listRes.status >= 300) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail backfill list failed (HTTP ${listRes.status})`);
      }
      for (const m of listRes.data?.messages ?? []) {
        addMessageId(m.id);
        if (orderedIds.length >= MAX_SYNC_MESSAGES) break;
      }
      const nextPageToken = listRes.data?.nextPageToken;
      if (nextPageToken) {
        const candidate = `backfill:${targetHistoryId}:${afterEpochSec}:${nextPageToken}`;
        if (candidate.length <= 4096 && /^[A-Za-z0-9._~+/=-]{1,1024}$/.test(nextPageToken)) {
          return candidate;
        }
      }
      return targetHistoryId;
    };

    if (backfillCursorMatch) {
      const targetHistoryId = backfillCursorMatch[1]!;
      const afterEpochSec = Number.parseInt(backfillCursorMatch[2]!, 10);
      const resumePageToken = backfillCursorMatch[3]!;
      nextCursor = await runBackfillPage(targetHistoryId, afterEpochSec, resumePageToken);
    } else if (historyCursorMatch) {
      const startHistoryId = historyCursorMatch[1]!;
      const initialSkip = historyCursorMatch[2] ? Number.parseInt(historyCursorMatch[2], 10) : 0;
      let pageToken: string | undefined;
      let lastProcessedHistoryId: string | null = null;
      let latestMailboxHistoryId: string | null = null;
      let overflowCursor: string | null = null;
      let capped = false;
      let isFirstRecord = true;

      for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
        const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const histRes = await providerJsonRequest<{
          historyId?: string;
          nextPageToken?: string;
          history?: Array<{ id?: string; messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }> }>;
        }>(
          'gmail',
          `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(startHistoryId)}&historyTypes=messageAdded&maxResults=50${pageParam}`,
          { method: 'GET', headers: authHeader },
          this.requestFn,
          this.egressOverrides,
        );
        if (histRes.status === 404) {
          historyExpired = true;
          break;
        }
        if (histRes.status === 401) {
          throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
        }
        if (histRes.status !== 200 || !histRes.data) {
          throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail history sync failed (HTTP ${histRes.status})`);
        }
        if (histRes.data.historyId) latestMailboxHistoryId = histRes.data.historyId;

        for (const h of histRes.data.history ?? []) {
          const recordIds: string[] = [];
          for (const added of h.messagesAdded ?? []) {
            const labels = added.message?.labelIds ?? [];
            if (labels.some((lbl) => GMAIL_EXCLUDED_LABELS.has(lbl))) continue;
            const id = added.message?.id;
            if (id && !seenIds.has(id) && !recordIds.includes(id)) recordIds.push(id);
          }

          const skipOffset = isFirstRecord ? initialSkip : 0;
          isFirstRecord = false;
          const remainingIds = skipOffset > 0 ? recordIds.slice(skipOffset) : recordIds;

          // Stop BEFORE accepting a record that would exceed MAX_SYNC_MESSAGES so we never advance
          // lastProcessedHistoryId past dropped overflow messages.
          if (orderedIds.length > 0 && orderedIds.length + remainingIds.length > MAX_SYNC_MESSAGES) {
            capped = true;
            break;
          }
          if (orderedIds.length === 0 && remainingIds.length > MAX_SYNC_MESSAGES) {
            for (const id of remainingIds.slice(0, MAX_SYNC_MESSAGES)) {
              addMessageId(id);
            }
            // Persist exact skip offset anchored to the last completed history record so leading
            // empty (draft/spam/trash-only) records are not replayed and cannot stall pagination.
            overflowCursor = `${lastProcessedHistoryId ?? startHistoryId}:skip:${skipOffset + MAX_SYNC_MESSAGES}`;
            capped = true;
            break;
          }
          for (const id of remainingIds) {
            addMessageId(id);
          }
          if (h.id) lastProcessedHistoryId = h.id;
        }
        if (capped) break;
        if (!histRes.data.nextPageToken) {
          pageToken = undefined;
          break;
        }
        pageToken = histRes.data.nextPageToken;
      }

      if (historyExpired) {
        seenIds.clear();
        orderedIds.length = 0;
        nextCursor = null;
      } else if (capped || pageToken) {
        // Never advance past unprocessed history records when capped or paginated beyond MAX_HISTORY_PAGES.
        nextCursor = overflowCursor ?? lastProcessedHistoryId ?? startHistoryId;
      } else {
        nextCursor = latestMailboxHistoryId ?? lastProcessedHistoryId ?? startHistoryId;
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
      if (profileRes.status < 200 || profileRes.status >= 300) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail profile read failed (HTTP ${profileRes.status})`);
      }
      const targetHistoryId = profileRes.data?.historyId ?? null;

      if (historyExpired && targetHistoryId) {
        // Expired historyId recovery: page through the entire gap since lastSyncedAt (minus a 1-day UTC buffer)
        // using a resumable backfill cursor, committing targetHistoryId only once all pages finish.
        const lastSyncedMs = args.lastSyncedAt ? Date.parse(args.lastSyncedAt) : Number.NaN;
        const afterEpochSec = !Number.isNaN(lastSyncedMs)
          ? Math.max(0, Math.floor((lastSyncedMs - 86_400_000) / 1000))
          : Math.max(0, Math.floor((Date.now() - 30 * 86_400_000) / 1000));
        nextCursor = await runBackfillPage(targetHistoryId, afterEpochSec);
      } else {
        if (targetHistoryId) nextCursor = targetHistoryId;
        const lookbackEpochSec = Math.max(0, Math.floor((Date.now() - INITIAL_SYNC_LOOKBACK_DAYS * 86_400_000) / 1000));
        const listQuery = encodeURIComponent(`-in:drafts -in:spam -in:trash after:${lookbackEpochSec}`);
        let listPageToken: string | undefined;
        for (let page = 0; page < 2 && orderedIds.length < MAX_SYNC_MESSAGES; page += 1) {
          const pageParam = listPageToken ? `&pageToken=${encodeURIComponent(listPageToken)}` : '';
          const listRes = await providerJsonRequest<{ messages?: Array<{ id?: string }>; nextPageToken?: string }>(
            'gmail',
            `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${MAX_SYNC_MESSAGES}&q=${listQuery}${pageParam}`,
            { method: 'GET', headers: authHeader },
            this.requestFn,
            this.egressOverrides,
          );
          if (listRes.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
          if (listRes.status < 200 || listRes.status >= 300) {
            throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail message list failed (HTTP ${listRes.status})`);
          }
          for (const m of listRes.data?.messages ?? []) {
            addMessageId(m.id);
            if (orderedIds.length >= MAX_SYNC_MESSAGES) break;
          }
          listPageToken = listRes.data?.nextPageToken;
          if (!listPageToken) break;
        }
      }
    }

    type GmailMessageDetail = {
      id?: string;
      threadId?: string;
      labelIds?: string[];
      internalDate?: string;
      snippet?: string;
      payload?: GmailPart & { headers?: Array<{ name?: string; value?: string }> };
    };

    const ownEmail = args.mailboxEmail.trim().toLowerCase();
    const out: RepMailboxNormalizedMessage[] = [];
    for (const id of orderedIds.slice(0, MAX_SYNC_MESSAGES)) {
      let detailRes: { status: number; data: GmailMessageDetail | null };
      try {
        detailRes = await providerJsonRequest<GmailMessageDetail>(
          'gmail',
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`,
          { method: 'GET', headers: authHeader },
          this.requestFn,
          this.egressOverrides,
        );
      } catch (error) {
        if (!isEgressSizeLimitError(error)) throw error;
        // One oversized email (for example inline base64 images > 1.5 MB) must never block the sync cursor;
        // fall back cleanly to headers + Gmail snippet via format=metadata.
        detailRes = await providerJsonRequest<GmailMessageDetail>(
          'gmail',
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Bcc&metadataHeaders=Subject`,
          { method: 'GET', headers: authHeader },
          this.requestFn,
          this.egressOverrides,
        );
      }

      if (detailRes.status === 404) continue;
      if (detailRes.status === 401) {
        throw new DomainError('OAUTH_EXPIRED', 401, 'Gmail access token expired');
      }
      if (detailRes.status !== 200 || !detailRes.data) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Gmail message fetch failed (HTTP ${detailRes.status})`);
      }
      const d = detailRes.data;
      if (!d.id || !d.threadId) continue;
      if ((d.labelIds ?? []).some((lbl) => GMAIL_EXCLUDED_LABELS.has(lbl))) continue;

      const header = (name: string): string =>
        d.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
      const headerValues = (name: string): string[] =>
        (d.payload?.headers ?? [])
          .filter((h) => h.name?.toLowerCase() === name && typeof h.value === 'string' && h.value.trim() !== '')
          .map((h) => h.value!);
      const fromList = extractEmailListWithTruncation(headerValues('from'), 1);
      const fromEmail = fromList.emails[0] ?? null;
      // Parse each To/Cc header independently (never raw-joining across headers before quote/comment stripping),
      // and keep Bcc separate from toEmails so Bcc addresses are checked against the privacy fence without ever
      // being persisted into to_emails or matched as CRM counterparties.
      const toCcList = extractEmailListWithTruncation([...headerValues('to'), ...headerValues('cc')]);
      const bccList = extractEmailListWithTruncation(headerValues('bcc'));
      const toEmails = toCcList.emails;
      const bccEmails = bccList.emails;
      const recipientsTruncated = fromList.truncated || toCcList.truncated || bccList.truncated;
      if (!fromEmail || toEmails.length === 0) continue;

      // Classify Gmail "Send mail as" aliases as outbound via the SENT label, falling back to fromEmail === ownEmail.
      const isSentLabel = (d.labelIds ?? []).includes('SENT');
      const direction: 'inbound' | 'outbound' = isSentLabel || fromEmail === ownEmail ? 'outbound' : 'inbound';
      const bodies = extractGmailBodies(d.payload);
      const sentMs = d.internalDate ? Number(d.internalDate) : Date.now();
      const sentAt = Number.isFinite(sentMs) ? new Date(sentMs).toISOString() : new Date().toISOString();

      out.push({
        providerMessageId: d.id,
        threadId: d.threadId,
        direction,
        fromEmail,
        toEmails,
        ...(bccEmails.length > 0 ? { bccEmails } : {}),
        ...(recipientsTruncated ? { recipientsTruncated: true } : {}),
        subject: boundText(header('subject'), MAX_ADAPTER_SUBJECT_CHARS),
        bodyHtml: boundNullableText(bodies.html, MAX_ADAPTER_BODY_CHARS),
        bodyText: boundNullableText(bodies.text ?? d.snippet ?? '', MAX_ADAPTER_BODY_CHARS),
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
    replyToProviderMessageId?: string | null;
  }): Promise<RepMailboxSendResult> {
    const safeFrom = sanitizeHeaderValue(args.fromEmail);
    const safeTo = sanitizeHeaderValue(args.toEmail);
    const safeSubject = sanitizeHeaderValue(args.subject);

    // Best-effort lookup of parent RFC 2822 Message-ID / References so external clients thread replies properly.
    let inReplyTo: string | null = null;
    let references: string | null = null;
    if (args.replyToProviderMessageId && !args.replyToProviderMessageId.startsWith('pending:')) {
      try {
        const metaRes = await providerJsonRequest<{
          payload?: { headers?: Array<{ name?: string; value?: string }> };
        }>(
          'gmail',
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(args.replyToProviderMessageId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
          { method: 'GET', headers: { authorization: `Bearer ${args.accessToken}` } },
          this.requestFn,
          this.egressOverrides,
        );
        if (metaRes.status === 200 && metaRes.data?.payload?.headers) {
          const hdr = (name: string) =>
            metaRes.data?.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
          const parentMsgId = sanitizeHeaderValue(hdr('message-id')).slice(0, 512);
          const parentRefs = sanitizeHeaderValue(hdr('references')).slice(0, 1500);
          if (parentMsgId) {
            inReplyTo = parentMsgId;
            references = parentRefs ? `${parentRefs} ${parentMsgId}` : parentMsgId;
          }
        }
      } catch {
        // Non-fatal: still send the reply with Gmail threadId if parent metadata is unavailable.
      }
    }

    const rfc2822Lines = [
      `From: ${safeFrom}`,
      `To: ${safeTo}`,
      `Subject: =?UTF-8?B?${Buffer.from(safeSubject, 'utf8').toString('base64')}?=`,
      ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
      ...(references ? [`References: ${references}`] : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      args.bodyText,
    ];
    const rfc2822 = rfc2822Lines.join('\r\n');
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
    if (res.status >= 500) {
      throw new DomainError(
        'MAILBOX_SEND_UNKNOWN',
        503,
        `Gmail send returned ambiguous status (HTTP ${res.status}); check Sent folder before resending`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new DomainError('MAILBOX_SEND_FAILED', res.status === 401 ? 401 : 503, `Gmail send failed (HTTP ${res.status})`);
    }
    const sentId = res.data?.id;
    if (!sentId) {
      throw new DomainError(
        'MAILBOX_SEND_UNKNOWN',
        503,
        `Gmail send returned ambiguous status (HTTP ${res.status}); check Sent folder before resending`,
      );
    }
    return {
      providerMessageId: sentId,
      threadId: res.data?.threadId ?? args.threadId,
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
      throw new DomainError('OAUTH_EXCHANGE_FAILED', 503, 'Không thể trao đổi mã xác thực với Microsoft 365');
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
      throw new DomainError('MAILBOX_PROFILE_FAILED', 503, 'Không thể đọc địa chỉ Microsoft 365 của tài khoản vừa kết nối');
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
    );
    if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
      // Only expire the user's mailbox on invalid_grant / interaction_required; treat invalid_client
      // or server errors as retryable 503 so an operator secret rotation never expires every rep's mailbox.
      const errCode = res.data?.error;
      const isUserGrantRevoked = errCode === 'invalid_grant' || errCode === 'interaction_required';
      throw new DomainError(
        'OAUTH_REFRESH_FAILED',
        isUserGrantRevoked ? 401 : 503,
        'Microsoft 365 token refresh failed',
      );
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

  async revokeMailboxToken(_accessToken: string): Promise<RepMailboxRevokeResult> {
    // Microsoft Graph has no app-scoped OAuth token revoke endpoint; /v1.0/me/revokeSignInSessions
    // would sign the user out of all Microsoft 365 apps across devices. Local disconnect drops
    // the sealed credential envelope immediately.
    return { revoked: false, permanent: true, reason: 'unsupported_by_provider' };
  }

  async syncDelta(args: {
    accessToken: string;
    mailboxEmail: string;
    cursor: string | null;
  }): Promise<RepMailboxSyncResult> {
    // First sync (no cursor): fetch up to the 25 newest messages (desc) within the bounded
    // INITIAL_SYNC_LOOKBACK_DAYS (14-day) window so the rep immediately sees current customer threads
    // without pulling stale historical mail.
    // Incremental sync (ISO cursor or validated @odata.nextLink continuation cursor): query
    // lastModifiedDateTime ge <cursor> ordered asc and follow @odata.nextLink across up to 2 pages
    // (capped at MAX_SYNC_MESSAGES = 50). If Graph returns another @odata.nextLink when capped, persist
    // that validated URL as nextCursor so the next sync continues seamlessly even across >50 tied timestamps.
    let resumeLinkCursor: string | null = null;
    if (args.cursor && args.cursor.length <= 4096) {
      try {
        const parsedResume = assertAllowedMailboxUrl('outlook', args.cursor);
        if (parsedResume.hostname.toLowerCase() === 'graph.microsoft.com' && parsedResume.pathname === '/v1.0/me/messages') {
          resumeLinkCursor = parsedResume.toString();
        }
      } catch {
        resumeLinkCursor = null;
      }
    }
    const isoCursor =
      !resumeLinkCursor &&
      args.cursor &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(args.cursor) &&
      !Number.isNaN(Date.parse(args.cursor))
        ? args.cursor
        : null;
    const isIncremental = Boolean(isoCursor || resumeLinkCursor);

    // Fallback ISO timestamp extracted from a resumeLinkCursor's $filter if the final continuation page is empty.
    let resumeFallbackIso: string | null = null;
    if (resumeLinkCursor) {
      const m = /lastModifiedDateTime\s+ge\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(
        new URL(resumeLinkCursor).searchParams.get('$filter') ?? '',
      );
      if (m?.[1] && !Number.isNaN(Date.parse(m[1]))) resumeFallbackIso = m[1];
    }

    type GraphMessageItem = {
      id?: string;
      conversationId?: string;
      parentFolderId?: string;
      isDraft?: boolean;
      from?: { emailAddress?: { address?: string } };
      toRecipients?: Array<{ emailAddress?: { address?: string } }>;
      ccRecipients?: Array<{ emailAddress?: { address?: string } }>;
      bccRecipients?: Array<{ emailAddress?: { address?: string } }>;
      subject?: string;
      body?: { contentType?: string; content?: string };
      bodyPreview?: string;
      receivedDateTime?: string;
      sentDateTime?: string;
      lastModifiedDateTime?: string;
    };

    type GraphMessagesBody = {
      value?: GraphMessageItem[];
      '@odata.nextLink'?: string;
    };

    const reqHeaders = {
      authorization: `Bearer ${args.accessToken}`,
      Prefer: 'outlook.body-content-type="text", IdType="ImmutableId"',
    };

    // Resolve Junk Email and Deleted Items folder IDs so Outlook skips spam/trash just like Gmail skips SPAM/TRASH.
    // Ignore only HTTP 404 (mailbox without that well-known folder); fail on 401, non-200/non-404, or transport errors
    // so transient Graph outages never cause Spam/Trash ingestion into CRM timelines.
    const excludedFolderIds = new Set<string>();
    for (const wellKnown of ['junkemail', 'deleteditems'] as const) {
      const folderRes = await providerJsonRequest<{ id?: string }>(
        'outlook',
        `https://graph.microsoft.com/v1.0/me/mailFolders/${wellKnown}?$select=id`,
        { method: 'GET', headers: reqHeaders },
        this.requestFn,
        this.egressOverrides,
      );
      if (folderRes.status === 401) {
        throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft 365 access token expired');
      }
      if (folderRes.status === 404) {
        continue;
      }
      if (folderRes.status !== 200) {
        throw new DomainError(
          'MAILBOX_SYNC_FAILED',
          503,
          `Microsoft Graph folder lookup failed for ${wellKnown} (HTTP ${folderRes.status})`,
        );
      }
      if (folderRes.data?.id) {
        excludedFolderIds.add(folderRes.data.id);
      }
    }

    const FULL_SELECT =
      'id,conversationId,parentFolderId,isDraft,from,toRecipients,ccRecipients,bccRecipients,subject,body,bodyPreview,receivedDateTime,sentDateTime,lastModifiedDateTime';
    const COMPACT_SELECT =
      'id,conversationId,parentFolderId,isDraft,from,toRecipients,ccRecipients,bccRecipients,subject,bodyPreview,receivedDateTime,sentDateTime,lastModifiedDateTime';

    const buildQueryUrl = (
      top: number,
      includeBody: boolean,
      filterIso: string | null,
      order: 'asc' | 'desc' = filterIso ? 'asc' : 'desc',
    ): string => {
      const params = new URLSearchParams({
        $top: String(top),
        $select: includeBody ? FULL_SELECT : COMPACT_SELECT,
        $orderby: `lastModifiedDateTime ${order}`,
      });
      if (filterIso) {
        params.set('$filter', `lastModifiedDateTime ge ${filterIso}`);
      }
      return `https://graph.microsoft.com/v1.0/me/messages?${params.toString()}`;
    };

    const rewriteUrlSelect = (rawUrl: string, includeBody: boolean, top?: number): string => {
      const parsed = new URL(rawUrl);
      if (top !== undefined) parsed.searchParams.set('$top', String(top));
      parsed.searchParams.set('$select', includeBody ? FULL_SELECT : COMPACT_SELECT);
      return parsed.toString();
    };

    const fetchPage = async (
      url: string,
      fallbackTop?: number,
      allowLinkRejection = false,
    ): Promise<
      | { rejectedLink: true; data: null; droppedBody: false }
      | { rejectedLink: false; data: GraphMessagesBody; droppedBody: boolean }
    > => {
      let res: { status: number; data: GraphMessagesBody | null };
      let droppedBody = false;
      try {
        res = await providerJsonRequest<GraphMessagesBody>(
          'outlook',
          url,
          { method: 'GET', headers: reqHeaders },
          this.requestFn,
          this.egressOverrides,
        );
      } catch (error) {
        if (!isEgressSizeLimitError(error)) throw error;
        // One oversized Outlook page (> 1.5 MB) must never stall the cursor: retry with a smaller $top
        // (preserving any $skiptoken on @odata.nextLink), and if still too large drop `body` for the list
        // call and hydrate per-message bodies individually so normal-sized emails never lose full text.
        try {
          res = await providerJsonRequest<GraphMessagesBody>(
            'outlook',
            rewriteUrlSelect(url, true, fallbackTop ?? 5),
            { method: 'GET', headers: reqHeaders },
            this.requestFn,
            this.egressOverrides,
          );
        } catch (retryErr) {
          if (!isEgressSizeLimitError(retryErr)) throw retryErr;
          droppedBody = true;
          res = await providerJsonRequest<GraphMessagesBody>(
            'outlook',
            rewriteUrlSelect(url, false, fallbackTop ?? 5),
            { method: 'GET', headers: reqHeaders },
            this.requestFn,
            this.egressOverrides,
          );
        }
      }
      if (res.status === 401) throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft 365 access token expired');
      if (allowLinkRejection && (res.status === 400 || res.status === 404 || res.status === 410)) {
        return { rejectedLink: true, data: null, droppedBody: false };
      }
      if (res.status < 200 || res.status >= 300 || !res.data) {
        throw new DomainError('MAILBOX_SYNC_FAILED', 503, `Microsoft Graph sync failed (HTTP ${res.status})`);
      }
      if (droppedBody && res.data.value) {
        // Hydrate full body per message on this compact page; only an individually oversized message stays on bodyPreview.
        for (const item of res.data.value) {
          if (!item.id || item.isDraft === true || (item.parentFolderId && excludedFolderIds.has(item.parentFolderId))) {
            continue;
          }
          try {
            const detailRes = await providerJsonRequest<{ body?: { contentType?: string; content?: string } }>(
              'outlook',
              `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(item.id)}?$select=body`,
              { method: 'GET', headers: reqHeaders },
              this.requestFn,
              this.egressOverrides,
            );
            if (detailRes.status === 401) {
              throw new DomainError('OAUTH_EXPIRED', 401, 'Microsoft 365 access token expired');
            }
            if (detailRes.status === 200 && detailRes.data?.body) {
              item.body = detailRes.data.body;
            }
          } catch (itemErr) {
            if (!isEgressSizeLimitError(itemErr)) throw itemErr;
          }
        }
      }
      return { rejectedLink: false, data: res.data, droppedBody };
    };

    const collected: GraphMessageItem[] = [];
    const startIso = isoCursor ?? resumeFallbackIso;
    const maxPages = isIncremental ? 4 : 1;
    const syncStartedAtMs = Date.now();
    const initialLookbackIso = !isIncremental
      ? new Date(syncStartedAtMs - INITIAL_SYNC_LOOKBACK_DAYS * 86_400_000).toISOString()
      : null;
    let pageUrl: string | null =
      resumeLinkCursor ??
      (isIncremental
        ? buildQueryUrl(25, true, isoCursor, 'asc')
        : buildQueryUrl(25, true, initialLookbackIso, 'desc'));
    let usingSavedLink = Boolean(resumeLinkCursor);
    let continuationLink: string | null = null;

    for (let page = 0; page < maxPages && pageUrl && collected.length < MAX_SYNC_MESSAGES; page += 1) {
      let pageRes = await fetchPage(pageUrl, 5, usingSavedLink);
      if (pageRes.rejectedLink) {
        // Saved @odata.nextLink expired or was rejected (400/404/410): restart cleanly from resumeFallbackIso.
        usingSavedLink = false;
        pageUrl = buildQueryUrl(25, true, resumeFallbackIso);
        pageRes = await fetchPage(pageUrl, 5, false);
      }
      usingSavedLink = false;
      const data = pageRes.data!;
      const items = data.value ?? [];
      let consumedAll = true;
      for (const item of items) {
        if (collected.length >= MAX_SYNC_MESSAGES) {
          consumedAll = false;
          break;
        }
        collected.push(item);
      }
      if (!isIncremental) {
        pageUrl = null;
        break;
      }
      const rawNext = data['@odata.nextLink'];
      let validatedNext: string | null = null;
      if (rawNext && rawNext.length <= 4096) {
        try {
          const parsedNextUrl = assertAllowedMailboxUrl('outlook', rawNext);
          if (parsedNextUrl.hostname.toLowerCase() === 'graph.microsoft.com' && parsedNextUrl.pathname === '/v1.0/me/messages') {
            const parsedNext = parsedNextUrl.toString();
            const candidateNext = pageRes.droppedBody ? rewriteUrlSelect(parsedNext, true) : parsedNext;
            if (candidateNext.length <= 4096) {
              validatedNext = candidateNext;
            }
          }
        } catch {
          validatedNext = null;
        }
      }
      if (!validatedNext) {
        pageUrl = null;
        break;
      }
      if (!consumedAll) {
        // Stay on the current pageUrl if a single page unexpectedly exceeded MAX_SYNC_MESSAGES.
        continuationLink = pageUrl.length <= 4096 ? pageUrl : null;
        pageUrl = null;
        break;
      }
      if (collected.length >= MAX_SYNC_MESSAGES || page + 1 >= maxPages) {
        continuationLink = validatedNext;
        pageUrl = null;
        break;
      }
      pageUrl = validatedNext;
    }

    const ownEmail = args.mailboxEmail.trim().toLowerCase();
    const out: RepMailboxNormalizedMessage[] = [];
    let latestCursor = startIso;
    for (const m of collected) {
      const modRaw = m.lastModifiedDateTime ?? m.sentDateTime ?? m.receivedDateTime;
      if (modRaw && !Number.isNaN(Date.parse(modRaw))) {
        const modIso = new Date(modRaw).toISOString();
        if (!latestCursor || modIso > latestCursor) latestCursor = modIso;
      }
      if (!m.id || m.isDraft === true) continue;
      if (m.parentFolderId && excludedFolderIds.has(m.parentFolderId)) continue;
      const rawFromAddress = m.from?.emailAddress?.address;
      const fromParsed = extractEmailListWithTruncation(rawFromAddress, 1);
      const fromEmail = fromParsed.emails[0] ?? null;

      const parseOutlookRecipientList = (
        list: ReadonlyArray<{ emailAddress?: { address?: string } }> | undefined,
        maxRecipients = 200,
      ): { emails: string[]; truncated: boolean } => {
        const emails: string[] = [];
        const seen = new Set<string>();
        let truncated = false;
        for (const r of list ?? []) {
          const rawAddr = r.emailAddress?.address;
          if (!rawAddr) continue;
          const parsed = extractEmailListWithTruncation(rawAddr, maxRecipients);
          if (parsed.truncated) truncated = true;
          for (const email of parsed.emails) {
            if (seen.has(email)) continue;
            if (emails.length >= maxRecipients) {
              truncated = true;
              break;
            }
            seen.add(email);
            emails.push(email);
          }
          if (emails.length >= maxRecipients && truncated) break;
        }
        return { emails, truncated };
      };

      const toCcParsed = parseOutlookRecipientList([...(m.toRecipients ?? []), ...(m.ccRecipients ?? [])]);
      const bccParsed = parseOutlookRecipientList(m.bccRecipients);
      const toEmails = toCcParsed.emails;
      const bccEmails = bccParsed.emails;
      const recipientsTruncated = fromParsed.truncated || toCcParsed.truncated || bccParsed.truncated;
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
        ...(bccEmails.length > 0 ? { bccEmails } : {}),
        ...(recipientsTruncated ? { recipientsTruncated: true } : {}),
        subject: boundText(m.subject, MAX_ADAPTER_SUBJECT_CHARS),
        bodyHtml: isHtml ? boundNullableText(rawContent, MAX_ADAPTER_BODY_CHARS) : null,
        bodyText: isHtml ? null : boundNullableText(rawContent, MAX_ADAPTER_BODY_CHARS),
        sentAt,
      });
    }

    // Prefer ISO timestamp whenever lastModifiedDateTime advanced (prevents $skip drift when earlier emails
    // are read/flagged between runs); persist @odata.nextLink ONLY when the entire batch shares startIso.
    // When an initial lookback window returns zero messages, advance to a safe baseline timestamp so future
    // ticks run incremental sync rather than repeating initial desc mode (#13216).
    const timestampAdvanced = Boolean(latestCursor && (!startIso || latestCursor > startIso));
    // 15-minute overlap buffer absorbs Graph search/indexing lag on empty initial windows (#13216).
    const emptyInitialCursor = !isIncremental && !latestCursor ? new Date(syncStartedAtMs - 15 * 60_000).toISOString() : null;
    const nextCursor = timestampAdvanced ? latestCursor : (continuationLink ?? latestCursor ?? emptyInitialCursor);
    return { messages: out, nextCursor };
  }

  async sendReply(args: {
    accessToken: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    bodyText: string;
    threadId: string;
    replyToProviderMessageId?: string | null;
  }): Promise<RepMailboxSendResult> {
    const immutableHeaders = {
      authorization: `Bearer ${args.accessToken}`,
      'content-type': 'application/json',
      Prefer: 'IdType="ImmutableId"',
    };
    const safeSubject = sanitizeHeaderValue(args.subject);
    const safeTo = sanitizeHeaderValue(args.toEmail);
    const replyTarget =
      args.replyToProviderMessageId &&
      !args.replyToProviderMessageId.startsWith('pending:') &&
      !args.replyToProviderMessageId.startsWith('outlook-sent-')
        ? args.replyToProviderMessageId
        : null;

    let draftId: string;
    let conversationId: string = args.threadId;

    const deleteDraftBestEffort = async (id: string) => {
      try {
        await providerJsonRequest<Record<string, unknown>>(
          'outlook',
          `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(id)}`,
          { method: 'DELETE', headers: { authorization: `Bearer ${args.accessToken}` } },
          this.requestFn,
          this.egressOverrides,
        );
      } catch {
        // Best-effort draft cleanup only.
      }
    };

    if (replyTarget) {
      const createReplyRes = await providerJsonRequest<{ id?: string; conversationId?: string }>(
        'outlook',
        `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(replyTarget)}/createReply`,
        {
          method: 'POST',
          headers: immutableHeaders,
          body: Buffer.from('{}', 'utf8'),
        },
        this.requestFn,
        this.egressOverrides,
      );
      if (createReplyRes.status < 200 || createReplyRes.status >= 300 || !createReplyRes.data?.id) {
        throw new DomainError(
          'MAILBOX_SEND_FAILED',
          createReplyRes.status === 401 ? 401 : 503,
          `Microsoft Graph createReply failed (HTTP ${createReplyRes.status})`,
        );
      }
      draftId = createReplyRes.data.id;
      if (createReplyRes.data.conversationId) conversationId = createReplyRes.data.conversationId;

      const patchRes = await providerJsonRequest<Record<string, unknown>>(
        'outlook',
        `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(draftId)}`,
        {
          method: 'PATCH',
          headers: immutableHeaders,
          body: Buffer.from(
            JSON.stringify({
              subject: safeSubject,
              body: { contentType: 'Text', content: args.bodyText },
              toRecipients: [{ emailAddress: { address: safeTo } }],
            }),
            'utf8',
          ),
        },
        this.requestFn,
        this.egressOverrides,
      );
      if (patchRes.status < 200 || patchRes.status >= 300) {
        if (patchRes.status >= 400 && patchRes.status < 500) {
          await deleteDraftBestEffort(draftId);
        }
        throw new DomainError(
          'MAILBOX_SEND_FAILED',
          patchRes.status === 401 ? 401 : 503,
          `Microsoft Graph draft update failed (HTTP ${patchRes.status})`,
        );
      }
    } else {
      const draftRes = await providerJsonRequest<{ id?: string; conversationId?: string }>(
        'outlook',
        'https://graph.microsoft.com/v1.0/me/messages',
        {
          method: 'POST',
          headers: immutableHeaders,
          body: Buffer.from(
            JSON.stringify({
              subject: safeSubject,
              body: { contentType: 'Text', content: args.bodyText },
              toRecipients: [{ emailAddress: { address: safeTo } }],
            }),
            'utf8',
          ),
        },
        this.requestFn,
        this.egressOverrides,
      );
      if (draftRes.status < 200 || draftRes.status >= 300 || !draftRes.data?.id) {
        throw new DomainError(
          'MAILBOX_SEND_FAILED',
          draftRes.status === 401 ? 401 : 503,
          `Microsoft Graph draft creation failed (HTTP ${draftRes.status})`,
        );
      }
      draftId = draftRes.data.id;
      if (draftRes.data.conversationId) conversationId = draftRes.data.conversationId;
    }

    const sendRes = await providerJsonRequest<Record<string, unknown>>(
      'outlook',
      `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(draftId)}/send`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${args.accessToken}` },
      },
      this.requestFn,
      this.egressOverrides,
    );
    if (sendRes.status >= 500) {
      throw new DomainError(
        'MAILBOX_SEND_UNKNOWN',
        503,
        `Microsoft Graph draft send returned ambiguous status (HTTP ${sendRes.status}); check Sent folder before resending`,
      );
    }
    if (sendRes.status < 200 || sendRes.status >= 300) {
      if (sendRes.status >= 400 && sendRes.status < 500) {
        await deleteDraftBestEffort(draftId);
      }
      throw new DomainError(
        'MAILBOX_SEND_FAILED',
        sendRes.status === 401 ? 401 : 503,
        `Microsoft Graph draft send failed (HTTP ${sendRes.status})`,
      );
    }

    return {
      providerMessageId: draftId,
      threadId: conversationId,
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

  async revokeMailboxToken(): Promise<RepMailboxRevokeResult> {
    // No external network call in sandbox mode.
    return { revoked: true };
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
