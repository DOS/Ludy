// SPDX-License-Identifier: AGPL-3.0-only
// SSRF-safe public B2B company website metadata probe (#8943):
// - Built strictly on @ludy/kernel-runtime guardedRequest (HTTPS-only, zero redirects, DNS-pinned public IP check,
//   <= 8 s timeout, <= 512 KiB response cap, rate-limited per user & org, zero cookies/secrets).
// - Extracts strictly public business metadata (domain status, page title, site name, meta description, safe HTTPS logo/favicon URL).
// - Scrubs accidental email addresses or phone numbers from metadata so ZERO personal data is returned.
import {
  type CrmEnrichmentWebsiteProbeOutput,
  type EnrichmentWebsiteStatus,
} from '@ludy/kernel-contract';
import { EgressError, guardedRequest, type EgressOptions } from '@ludy/kernel-runtime';
import { RateLimiter } from './rate-limit.ts';

export const WEBSITE_PROBE_TIMEOUT_MS = 8_000;
export const WEBSITE_PROBE_MAX_BYTES = 512 * 1024;
export const WEBSITE_PROBE_TITLE_MAX = 160;
export const WEBSITE_PROBE_SITE_NAME_MAX = 120;
export const WEBSITE_PROBE_DESCRIPTION_MAX = 300;
export const WEBSITE_PROBE_LOGO_URL_MAX = 512;

export interface WebsiteProbeOptions {
  request?: typeof guardedRequest;
  resolve?: EgressOptions['resolve'];
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
  perUserPerMinute?: number;
  perOrgPerMinute?: number;
}

export interface WebsiteProbeService {
  probe(input: { url: string; orgId: string; userId: string }): Promise<CrmEnrichmentWebsiteProbeOutput>;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function isPrivateOrReservedHost(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare.endsWith('.internal') ||
    bare.endsWith('.arpa')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1, 5).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b, c] = octets as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 31 && c === 196) ||
      (a === 192 && b === 52 && c === 193) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 175 && c === 48) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return true;
    }
    return false;
  }
  if (bare.includes(':')) {
    if (
      bare.startsWith('::') ||
      bare.startsWith('0:') ||
      bare.startsWith('64:ff9b:') ||
      bare.startsWith('100::') ||
      bare.startsWith('2001:db8:') ||
      bare.startsWith('2001:0db8:') ||
      bare.startsWith('2001::') ||
      bare.startsWith('2002:') ||
      bare.startsWith('3fff:') ||
      bare.startsWith('fc') ||
      bare.startsWith('fd') ||
      bare.startsWith('ff') ||
      /^fe[89ab][0-9a-f]:/.test(bare) ||
      /^fe[c-f][0-9a-f]:/.test(bare)
    ) {
      return true;
    }
    return false;
  }
  return !bare.includes('.');
}

/** Validates and normalizes an HTTPS-only public B2B URL; returns null for non-HTTPS, credentials, or private/reserved hosts. */
export function normalizePublicHttpsUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > WEBSITE_PROBE_LOGO_URL_MAX || /[\s\p{Cc}]/u.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  if (!parsed.hostname || isPrivateOrReservedHost(parsed.hostname)) return null;
  parsed.hash = '';
  if (parsed.toString().length > WEBSITE_PROBE_LOGO_URL_MAX) return null;
  return parsed;
}

const EMAIL_SCRUB_RE = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const PHONE_SCRUB_RE = /(?<![\d+])\(?(?:\+?84|0)\)?(?:[ .()-]*\d){8,11}(?!\d)/g;

function cleanPublicMetaText(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const decoded = decodeHtmlEntities(raw.replace(/<[^>]*>/g, ' '));
  const scrubbed = decoded
    .replace(EMAIL_SCRUB_RE, '')
    .replace(PHONE_SCRUB_RE, '')
    .replace(/[\p{Cc}\p{Cf}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!scrubbed) return null;
  if (scrubbed.length <= maxLen) return scrubbed;
  return scrubbed.slice(0, maxLen).trim() || null;
}

function decodeHtmlBody(bytes: Uint8Array, contentType: string | null): string {
  const headerMatch = /charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i.exec(contentType ?? '');
  let charset = headerMatch?.[1]?.toLowerCase() ?? 'utf-8';
  if (!headerMatch) {
    const headLatin1 = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
    const metaMatch = /<meta[^>]+charset=["']?([a-zA-Z0-9_-]+)/i.exec(headLatin1);
    if (metaMatch?.[1]) charset = metaMatch[1].toLowerCase();
  }
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const match of tag.matchAll(attrRe)) {
    const name = match[1]?.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    if (name && !(name in attrs)) {
      attrs[name] = val;
    }
  }
  return attrs;
}

function resolveSafeHttpsLogoUrl(rawHref: string | null | undefined, baseUrl: URL): string | null {
  if (!rawHref) return null;
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (!trimmed || /^data:|^javascript:|^vbscript:/i.test(trimmed)) return null;
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  const normalized = normalizePublicHttpsUrl(resolved.toString());
  if (!normalized) return null;
  const out = normalized.toString();
  return out.length <= WEBSITE_PROBE_LOGO_URL_MAX ? out : null;
}

export function extractPublicWebsiteMetadata(
  bytes: Uint8Array,
  contentType: string | null,
  baseUrl: URL,
): {
  ok: boolean;
  title: string | null;
  siteName: string | null;
  description: string | null;
  logoUrl: string | null;
} {
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== '' && mediaType !== 'text/html' && mediaType !== 'application/xhtml+xml') {
    return { ok: false, title: null, siteName: null, description: null, logoUrl: null };
  }

  const fullHtml = decodeHtmlBody(bytes, contentType);
  // Only inspect head / opening slice (up to 64 KiB of characters) to bound regex work cleanly.
  const headEnd = fullHtml.toLowerCase().indexOf('</head>');
  const slice = headEnd >= 0 ? fullHtml.slice(0, Math.min(headEnd + 7, 65_536)) : fullHtml.slice(0, 65_536);

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(slice);
  let title = cleanPublicMetaText(titleMatch?.[1], WEBSITE_PROBE_TITLE_MAX);
  let ogTitle: string | null = null;
  let siteName: string | null = null;
  let description: string | null = null;
  let ogDescription: string | null = null;
  let ogImage: string | null = null;
  let iconUrl: string | null = null;

  for (const match of slice.matchAll(/<meta\b[^>]{1,1000}>/gi)) {
    const attrs = parseAttributes(match[0]);
    const key = (attrs.property ?? attrs.name ?? '').trim().toLowerCase();
    const content = attrs.content;
    if (!key || !content) continue;
    if (key === 'og:site_name' && !siteName) {
      siteName = cleanPublicMetaText(content, WEBSITE_PROBE_SITE_NAME_MAX);
    } else if (key === 'application-name' && !siteName) {
      siteName = cleanPublicMetaText(content, WEBSITE_PROBE_SITE_NAME_MAX);
    } else if (key === 'og:title' && !ogTitle) {
      ogTitle = cleanPublicMetaText(content, WEBSITE_PROBE_TITLE_MAX);
    } else if (key === 'description' && !description) {
      description = cleanPublicMetaText(content, WEBSITE_PROBE_DESCRIPTION_MAX);
    } else if (key === 'og:description' && !ogDescription) {
      ogDescription = cleanPublicMetaText(content, WEBSITE_PROBE_DESCRIPTION_MAX);
    } else if (key === 'og:image' && !ogImage) {
      ogImage = resolveSafeHttpsLogoUrl(content, baseUrl);
    }
  }

  for (const match of slice.matchAll(/<link\b[^>]{1,1000}>/gi)) {
    const attrs = parseAttributes(match[0]);
    const rel = (attrs.rel ?? '').trim().toLowerCase();
    const href = attrs.href;
    if (!rel || !href) continue;
    const tokens = rel.split(/\s+/);
    if (tokens.includes('icon') || tokens.includes('apple-touch-icon')) {
      const safe = resolveSafeHttpsLogoUrl(href, baseUrl);
      if (safe) {
        iconUrl = safe;
        if (tokens.includes('apple-touch-icon')) break;
      }
    }
  }

  title = title ?? ogTitle;
  description = description ?? ogDescription;
  const logoUrl = iconUrl ?? ogImage;

  return { ok: true, title, siteName, description, logoUrl };
}

function emptyProbeResult(
  normalizedUrl: string,
  domain: string,
  domainStatus: EnrichmentWebsiteStatus,
  probedAt: string,
  httpStatus: number | null = null,
): CrmEnrichmentWebsiteProbeOutput {
  return {
    normalizedUrl,
    domain,
    domainStatus,
    httpStatus,
    title: null,
    siteName: null,
    description: null,
    logoUrl: null,
    probedAt,
  };
}

export function createCompanyWebsiteProbeService(options: WebsiteProbeOptions = {}): WebsiteProbeService {
  const runRequest = options.request ?? guardedRequest;
  const resolve = options.resolve;
  const timeoutMs = Math.min(Math.max(500, options.timeoutMs ?? WEBSITE_PROBE_TIMEOUT_MS), WEBSITE_PROBE_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? WEBSITE_PROBE_MAX_BYTES), WEBSITE_PROBE_MAX_BYTES);
  const now = options.now ?? Date.now;
  const perUser = new RateLimiter({ perMinute: options.perUserPerMinute ?? 15, maxKeys: 10_000, now });
  const perOrg = new RateLimiter({ perMinute: options.perOrgPerMinute ?? 60, maxKeys: 5_000, now });

  return {
    async probe({ url, orgId, userId }): Promise<CrmEnrichmentWebsiteProbeOutput> {
      const probedAt = new Date(now()).toISOString();
      const parsed = normalizePublicHttpsUrl(url);
      if (!parsed) {
        return emptyProbeResult('', '', 'blocked', probedAt);
      }
      const normalizedUrl = parsed.toString();
      const domain = parsed.hostname.toLowerCase();

      if (!perUser.take(`${orgId}:${userId}`).allowed || !perOrg.take(orgId).allowed) {
        return emptyProbeResult(normalizedUrl, domain, 'rate_limited', probedAt);
      }

      const egressOptions: EgressOptions = {
        httpsOnly: true,
        maxRedirects: 0,
        timeoutMs,
        maxBytes,
        overLimit: 'fail',
        accept: 'text/html,application/xhtml+xml;q=0.9',
        ...(resolve ? { resolve } : {}),
      };

      let response;
      try {
        response = await runRequest(
          normalizedUrl,
          {
            method: 'GET',
            // Zero cookies, zero auth headers, strictly public anonymous GET.
            headers: {
              accept: 'text/html,application/xhtml+xml;q=0.9',
            },
          },
          egressOptions,
        );
      } catch (error: unknown) {
        if (error instanceof EgressError) {
          if (error.code === 'timeout') return emptyProbeResult(normalizedUrl, domain, 'timeout', probedAt);
          if (error.code === 'too_large') return emptyProbeResult(normalizedUrl, domain, 'too_large', probedAt);
          if (error.code === 'redirects') return emptyProbeResult(normalizedUrl, domain, 'redirect_blocked', probedAt);
          if (error.code === 'blocked' || error.code === 'invalid_url') {
            return emptyProbeResult(normalizedUrl, domain, 'blocked', probedAt);
          }
          return emptyProbeResult(normalizedUrl, domain, 'network_error', probedAt);
        }
        return emptyProbeResult(normalizedUrl, domain, 'network_error', probedAt);
      }

      if (response.status >= 300 && response.status < 400) {
        return emptyProbeResult(normalizedUrl, domain, 'redirect_blocked', probedAt, response.status);
      }
      if (response.status < 200 || response.status >= 300) {
        return emptyProbeResult(normalizedUrl, domain, 'http_error', probedAt, response.status);
      }
      if (response.body.byteLength > maxBytes) {
        return emptyProbeResult(normalizedUrl, domain, 'too_large', probedAt, response.status);
      }

      const extracted = extractPublicWebsiteMetadata(response.body, response.contentType, parsed);
      if (!extracted.ok) {
        return emptyProbeResult(normalizedUrl, domain, 'not_html', probedAt, response.status);
      }

      return {
        normalizedUrl,
        domain,
        domainStatus: 'reachable',
        httpStatus: response.status,
        title: extracted.title,
        siteName: extracted.siteName,
        description: extracted.description,
        logoUrl: extracted.logoUrl,
        probedAt,
      };
    },
  };
}
