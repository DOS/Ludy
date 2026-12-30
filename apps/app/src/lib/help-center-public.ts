// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for the public Customer Support Help Center (/-/help/:orgSlug, #13306) and Inbox quick-insert.
// Pure functions kept apart from React components so they can be unit tested without a DOM.
import {
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_EMBED_ORIGINS_MAX,
  HELP_CENTER_ORG_SLUG_MAX,
  HELP_CENTER_PUBLIC_PREFIX,
  HELP_CENTER_SEARCH_QUERY_MAX,
  HELP_CENTER_SLUG_PATTERN,
  WEB_INQUIRY_CONSENT_VERSION,
  normalizeHelpCenterEmbedOrigin,
  zHelpCenterPublicArticleResponse,
  zHelpCenterPublicInquiryResult,
  zHelpCenterPublicList,
  zHelpCenterPublicVoteResult,
  type HelpCenterPublicArticleResponse,
  type HelpCenterPublicList,
  type HelpCenterPublicVoteResult,
} from '@ludy/kernel-contract';
import { apiUrl, serverOrigin } from './api-base.ts';
import { publicPortalUrl, resolvePublicSubdomainBase } from './public-portal-url.ts';

export type PublicHelpListFetchResult =
  | { kind: 'ok'; data: HelpCenterPublicList }
  | { kind: 'notFound' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export type PublicHelpArticleFetchResult =
  | { kind: 'ok'; data: HelpCenterPublicArticleResponse }
  | { kind: 'notFound' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export type PublicHelpVoteFetchResult =
  | { kind: 'ok'; data: HelpCenterPublicVoteResult }
  | { kind: 'notFound' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export type PublicHelpInquirySubmitResult =
  | { kind: 'ok' }
  | { kind: 'notFound' }
  | { kind: 'validation'; message: string }
  | { kind: 'rateLimited'; message?: string }
  | { kind: 'error' };

export interface PublicHelpInquiryDraft {
  readonly name: string;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly message: string;
  readonly consent: true;
  readonly website?: string | undefined;
}

export function normalizeHelpSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidHelpOrgSlug(raw: string): boolean {
  const slug = normalizeHelpSlug(raw);
  return slug.length > 0 && slug.length <= HELP_CENTER_ORG_SLUG_MAX && HELP_CENTER_SLUG_PATTERN.test(slug);
}

export function isValidHelpArticleSlug(raw: string): boolean {
  const slug = normalizeHelpSlug(raw);
  return slug.length > 0 && slug.length <= HELP_CENTER_ARTICLE_SLUG_MAX && HELP_CENTER_SLUG_PATTERN.test(slug);
}

export function slugifyHelpTitle(input: string, maxLength = HELP_CENTER_ARTICLE_SLUG_MAX): string {
  const folded = input
    .trim()
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replaceAll(/-+$/g, '');
  return folded;
}

export function publicHelpCenterPath(orgSlug: string): string {
  return `${HELP_CENTER_PUBLIC_PREFIX}/${encodeURIComponent(normalizeHelpSlug(orgSlug))}`;
}

export function publicHelpArticlePath(orgSlug: string, articleSlug: string): string {
  return `${HELP_CENTER_PUBLIC_PREFIX}/${encodeURIComponent(normalizeHelpSlug(orgSlug))}/${encodeURIComponent(normalizeHelpSlug(articleSlug))}`;
}

export function publicHelpCenterUrl(origin: string, orgSlug: string, subdomainBase?: string | null): string {
  return publicPortalUrl({
    origin,
    orgSlug,
    portalPath: '/help',
    fallbackPath: publicHelpCenterPath(orgSlug),
    subdomainBase,
  });
}

export function publicHelpArticleUrl(
  origin: string,
  orgSlug: string,
  articleSlug: string,
  subdomainBase?: string | null,
): string {
  const encodedArticle = encodeURIComponent(normalizeHelpSlug(articleSlug));
  return publicPortalUrl({
    origin,
    orgSlug,
    portalPath: `/help/${encodedArticle}`,
    fallbackPath: publicHelpArticlePath(orgSlug, articleSlug),
    subdomainBase,
  });
}

export function publicHelpCenterEmbedUrl(origin: string, orgSlug: string, subdomainBase?: string | null): string {
  return publicPortalUrl({
    origin,
    orgSlug,
    portalPath: '/help?embed=1',
    fallbackPath: `${publicHelpCenterPath(orgSlug)}?embed=1`,
    subdomainBase,
  });
}

export function buildHelpCenterEmbedSnippet(
  origin: string,
  orgSlug: string,
  title = 'Trung tâm trợ giúp',
  subdomainBase?: string | null,
): string {
  const url = publicHelpCenterEmbedUrl(origin, orgSlug, subdomainBase);
  const safeTitle =
    title
      .trim()
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;') || 'Trung tâm trợ giúp';
  return `<iframe src="${url}" title="${safeTitle}" width="100%" height="640" loading="lazy" referrerpolicy="no-referrer" style="border:0;border-radius:12px"></iframe>`;
}

// The snippet an admin copies. When a public org subdomain base is configured, uses https://<orgSlug>.<base>/help?embed=1
// (the edge Worker forwards the kernel's frame-ancestors allowlist). Otherwise its iframe loads from the kernel (#13425),
// because an app hosted on another origin (Vercel) answers every page with X-Frame-Options DENY.
export function helpCenterEmbedSnippet(orgSlug: string, title?: string): string {
  const origin = typeof window === 'undefined' ? '' : serverOrigin();
  const subdomainBase = resolvePublicSubdomainBase();
  return buildHelpCenterEmbedSnippet(origin, orgSlug, title, subdomainBase);
}

export function parseHelpCenterEmbedOriginsText(raw: string): {
  origins: string[];
  invalid: string[];
  tooMany: boolean;
} {
  const tokens = raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const origins: string[] = [];
  const invalid: string[] = [];
  for (const token of tokens) {
    const normalized = normalizeHelpCenterEmbedOrigin(token);
    if (!normalized) {
      invalid.push(token);
      continue;
    }
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return {
    origins,
    invalid,
    tooMany: origins.length > HELP_CENTER_EMBED_ORIGINS_MAX,
  };
}

// Deterministic plain-text + URL snippet for Inbox quick-insert across Messenger, Zalo, Instagram, WhatsApp, and Email.
export function formatHelpArticleInboxSnippet(title: string, url: string): string {
  const cleanTitle = title.replaceAll(/[\r\n]+/g, ' ').trim();
  const cleanUrl = url.trim();
  if (!cleanTitle) return cleanUrl;
  return `${cleanTitle}\n${cleanUrl}`;
}

export async function fetchPublicHelpList(
  orgSlug: string,
  query?: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PublicHelpListFetchResult> {
  if (!isValidHelpOrgSlug(orgSlug)) return { kind: 'notFound' };
  const slug = normalizeHelpSlug(orgSlug);
  const trimmedQuery = (query ?? '').trim().slice(0, HELP_CENTER_SEARCH_QUERY_MAX);
  const qs = trimmedQuery ? `?q=${encodeURIComponent(trimmedQuery)}` : '';
  const init: RequestInit = {
    method: 'GET',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  };
  if (signal !== undefined) init.signal = signal;

  try {
    const res = await doFetch(apiUrl(`/api/help-center/${encodeURIComponent(slug)}${qs}`), init);
    if (res.status === 404) return { kind: 'notFound' };
    if (res.status === 429) return { kind: 'rateLimited' };
    if (!res.ok) return { kind: 'error' };
    const raw: unknown = await res.json();
    const parsed = zHelpCenterPublicList.safeParse(raw);
    if (!parsed.success) return { kind: 'error' };
    return { kind: 'ok', data: parsed.data };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { kind: 'error' };
  }
}

export async function fetchPublicHelpArticle(
  orgSlug: string,
  articleSlug: string,
  doFetch: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PublicHelpArticleFetchResult> {
  if (!isValidHelpOrgSlug(orgSlug) || !isValidHelpArticleSlug(articleSlug)) return { kind: 'notFound' };
  const init: RequestInit = {
    method: 'GET',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  };
  if (signal !== undefined) init.signal = signal;

  try {
    const res = await doFetch(
      apiUrl(
        `/api/help-center/${encodeURIComponent(normalizeHelpSlug(orgSlug))}/articles/${encodeURIComponent(normalizeHelpSlug(articleSlug))}`,
      ),
      init,
    );
    if (res.status === 404) return { kind: 'notFound' };
    if (res.status === 429) return { kind: 'rateLimited' };
    if (!res.ok) return { kind: 'error' };
    const raw: unknown = await res.json();
    const parsed = zHelpCenterPublicArticleResponse.safeParse(raw);
    if (!parsed.success) return { kind: 'error' };
    return { kind: 'ok', data: parsed.data };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { kind: 'error' };
  }
}

export async function submitPublicHelpVote(
  orgSlug: string,
  articleSlug: string,
  helpful: boolean,
  doFetch: typeof fetch = fetch,
): Promise<PublicHelpVoteFetchResult> {
  if (!isValidHelpOrgSlug(orgSlug) || !isValidHelpArticleSlug(articleSlug)) return { kind: 'notFound' };
  try {
    const res = await doFetch(
      apiUrl(
        `/api/help-center/${encodeURIComponent(normalizeHelpSlug(orgSlug))}/articles/${encodeURIComponent(normalizeHelpSlug(articleSlug))}/vote`,
      ),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ helpful }),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      },
    );
    if (res.status === 404) return { kind: 'notFound' };
    if (res.status === 429) return { kind: 'rateLimited' };
    if (!res.ok) return { kind: 'error' };
    const raw: unknown = await res.json();
    const parsed = zHelpCenterPublicVoteResult.safeParse(raw);
    if (!parsed.success) return { kind: 'error' };
    return { kind: 'ok', data: parsed.data };
  } catch {
    return { kind: 'error' };
  }
}

export function helpVoteStorageKey(orgSlug: string, articleSlug: string): string {
  return `ludy:help-vote:${normalizeHelpSlug(orgSlug)}:${normalizeHelpSlug(articleSlug)}`;
}

export function readStoredHelpVote(
  orgSlug: string,
  articleSlug: string,
  storage?: Pick<Storage, 'getItem'> | null,
): 'yes' | 'no' | null {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : null);
    const val = store?.getItem(helpVoteStorageKey(orgSlug, articleSlug));
    return val === 'yes' || val === 'no' ? val : null;
  } catch {
    return null;
  }
}

export function writeStoredHelpVote(
  orgSlug: string,
  articleSlug: string,
  choice: 'yes' | 'no',
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : null);
    store?.setItem(helpVoteStorageKey(orgSlug, articleSlug), choice);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function hasLeadingZeroBits(digest: Uint8Array, bits: number): boolean {
  let remaining = bits;
  for (let i = 0; i < digest.length && remaining > 0; i += 1) {
    const byte = digest[i] ?? 0;
    if (remaining >= 8) {
      if (byte !== 0) return false;
      remaining -= 8;
    } else {
      const mask = 0xff << (8 - remaining);
      return (byte & mask) === 0;
    }
  }
  return remaining <= 0;
}

export async function solveHelpInquiryPow(
  token: string,
  difficulty: number,
  maxIterations = 500_000,
): Promise<string | null> {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) return null;
  const bits = Math.max(1, Math.min(24, difficulty));
  const encoder = new TextEncoder();
  for (let i = 0; i < maxIterations; i += 1) {
    const candidate = i.toString(36);
    const bytes = encoder.encode(`${token}:${candidate}`);
    const hashBuf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    if (hasLeadingZeroBits(new Uint8Array(hashBuf), bits)) return candidate;
  }
  return null;
}

export async function submitPublicHelpInquiry(
  orgSlug: string,
  draft: PublicHelpInquiryDraft,
  doFetch: typeof fetch = fetch,
): Promise<PublicHelpInquirySubmitResult> {
  if (!isValidHelpOrgSlug(orgSlug)) return { kind: 'notFound' };
  const endpoint = apiUrl(`/api/help-center/${encodeURIComponent(normalizeHelpSlug(orgSlug))}/inquiry`);
  const basePayload = {
    name: draft.name.trim(),
    ...(draft.email?.trim() ? { email: draft.email.trim() } : {}),
    ...(draft.phone?.trim() ? { phone: draft.phone.trim() } : {}),
    message: draft.message.trim(),
    consent: true as const,
    consentVersion: WEB_INQUIRY_CONSENT_VERSION,
    ...(draft.website ? { website: draft.website } : {}),
  };

  const postOnce = (payload: Record<string, unknown>) =>
    doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });

  try {
    let res = await postOnce(basePayload);
    if (res.status === 429) {
      const errBody = (await res.json().catch(() => null)) as {
        code?: unknown;
        message?: unknown;
        challenge?: { kind?: unknown; token?: unknown; difficulty?: unknown };
      } | null;
      if (
        errBody?.code === 'CHALLENGE_REQUIRED' &&
        errBody.challenge?.kind === 'pow' &&
        typeof errBody.challenge.token === 'string' &&
        typeof errBody.challenge.difficulty === 'number'
      ) {
        const nonce = await solveHelpInquiryPow(errBody.challenge.token, errBody.challenge.difficulty);
        if (nonce) {
          res = await postOnce({
            ...basePayload,
            challengeToken: errBody.challenge.token,
            challengeNonce: nonce,
          });
        } else {
          return {
            kind: 'rateLimited',
            ...(typeof errBody.message === 'string' ? { message: errBody.message } : {}),
          };
        }
      } else {
        return {
          kind: 'rateLimited',
          ...(typeof errBody?.message === 'string' ? { message: errBody.message } : {}),
        };
      }
    }

    if (res.status === 404) return { kind: 'notFound' };
    if (res.status === 429) {
      const errBody = (await res.json().catch(() => null)) as { message?: unknown } | null;
      return {
        kind: 'rateLimited',
        ...(typeof errBody?.message === 'string' ? { message: errBody.message } : {}),
      };
    }
    if (res.status === 422 || res.status === 400 || res.status === 413) {
      const errBody = (await res.json().catch(() => null)) as { message?: unknown; detail?: unknown } | null;
      const msg =
        typeof errBody?.message === 'string'
          ? errBody.message
          : typeof errBody?.detail === 'string'
            ? errBody.detail
            : '';
      return { kind: 'validation', message: msg };
    }
    if (!res.ok) return { kind: 'error' };
    const raw: unknown = await res.json().catch(() => null);
    const parsed = zHelpCenterPublicInquiryResult.safeParse(raw);
    return parsed.success ? { kind: 'ok' } : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}
