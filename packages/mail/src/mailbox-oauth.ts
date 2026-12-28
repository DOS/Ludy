// SPDX-License-Identifier: AGPL-3.0-only
// Shared OAuth 2.0 PKCE, SSRF-locked provider HTTP helpers, and linear-time RFC 5322 email header parsing
// used by both Ludy Mail connectors (#13414) and CRM rep-mailbox adapters (#13111).
import { createHash, randomBytes } from 'node:crypto';
import { DomainError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';

export type OAuthMailboxProvider = 'gmail' | 'outlook';

export const OAUTH_MAILBOX_ALLOWED_HOSTS: Readonly<Record<OAuthMailboxProvider, ReadonlySet<string>>> = {
  gmail: new Set(['oauth2.googleapis.com', 'gmail.googleapis.com']),
  outlook: new Set(['login.microsoftonline.com', 'graph.microsoft.com']),
};

export type MailboxRequestFn = typeof guardedRequest;

const MAX_PROVIDER_BYTES = 1_500_000;
const PROVIDER_TIMEOUT_MS = 15_000;

export function createPkcePair(): { codeVerifier: string; codeChallenge: string; method: 'S256' } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, method: 'S256' };
}

/** Validates that a target URL is strictly HTTPS on an exact allowlisted official provider host. */
export function assertAllowedOAuthMailboxUrl(provider: OAuthMailboxProvider, rawUrl: string): URL {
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
  if (!OAUTH_MAILBOX_ALLOWED_HOSTS[provider].has(host)) {
    throw new DomainError('MAILBOX_HOST_BLOCKED', 400, `Provider host ${host} is not allowlisted`);
  }
  return parsed;
}

export async function providerOAuthJsonRequest<T>(
  provider: OAuthMailboxProvider,
  rawUrl: string,
  req: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; headers?: Readonly<Record<string, string>>; body?: Buffer },
  requestFn: MailboxRequestFn = guardedRequest,
  egressOverrides?: Partial<EgressOptions>,
  userAgent = 'Ludy-Mail/1',
): Promise<{ status: number; data: T | null }> {
  const url = assertAllowedOAuthMailboxUrl(provider, rawUrl);
  const allowed = OAUTH_MAILBOX_ALLOWED_HOSTS[provider];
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
      userAgent,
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
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else {
      out += value[i]!;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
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
        truncated = true;
      }
      if (countDistinctAddrSpecsInSegment(segment) > 1) {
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
