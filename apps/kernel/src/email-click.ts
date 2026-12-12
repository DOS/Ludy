// SPDX-License-Identifier: AGPL-3.0-only
// Public Email campaign click-count and safe-redirect endpoint (GET /-/c/:token, #545, Email plan 3.8 & 3.11).
// Verifies HMAC-SHA256 tokens using the dedicated click/unsubscribe key ring (zero PII), gates org access via
// publicPageAllowed (ludy_email.public_page_org + billing entitlement), resolves target_url strictly from
// ludy_email.campaign_link via ludy_email.campaign_click_resolve (never an open redirect), and increments
// click_count only when marketing_setting.click_tracking_enabled is true.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Runtime } from '@ludy/kernel-runtime';
import { verifyCampaignClickToken, type UnsubscribeKeyRing } from './email-unsubscribe-tokens.ts';
import { isAutomated } from './public-edge.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const EMAIL_CLICK_REDIRECTS_PER_MINUTE = 240;

export const EMAIL_CLICK_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const EMAIL_CLICK_HEADERS = {
  'content-security-policy': EMAIL_CLICK_CSP,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
} as const;

export interface ResolvedCampaignClick {
  readonly targetUrl: string;
  readonly revision: number;
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export async function resolveCampaignClickRedirect(
  runtime: Runtime,
  rawToken: string,
  keyRing: UnsubscribeKeyRing,
  nowMs?: number,
  userAgent?: string,
): Promise<ResolvedCampaignClick | null> {
  const verified = verifyCampaignClickToken(rawToken, keyRing, nowMs);
  if (!verified) return null;
  const gateKey = `${verified.orgId}:${verified.linkId}`;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'campaign_click' }, gateKey))) return null;
  const countClick = !isAutomated(userAgent);
  const resolved = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ target_url: string; revision: number }>`
      WITH _cfg AS MATERIALIZED (
        SELECT pg_catalog.set_config('ludy_email.click_count_enabled', ${countClick ? '1' : '0'}, true) AS _v
      )
      SELECT r.target_url, r.revision
        FROM _cfg
        CROSS JOIN LATERAL ludy_email.campaign_click_resolve(
          CASE WHEN _cfg._v IS NOT NULL THEN ${verified.orgId}::uuid END,
          ${verified.campaignId}::uuid,
          ${verified.linkId}::uuid,
          ${verified.urlHash}
        ) AS r`.execute(db);
    return rows[0] ?? null;
  });
  if (!resolved || !isSafeHttpUrl(resolved.target_url)) return null;
  const urlSha256 = createHash('sha256').update(resolved.target_url, 'utf8').digest('hex');
  if (urlSha256 !== verified.urlHash) return null;
  return {
    targetUrl: resolved.target_url,
    revision: Number(resolved.revision),
  };
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  '#39': "'",
  lt: '<',
  gt: '>',
};

function unescapeHtmlAttr(raw: string): string {
  return raw.replace(/&(amp|quot|#39|lt|gt);/g, (_m, key: string) => HTML_ENTITIES[key] ?? _m);
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isUnsubscribeOrPreferenceHref(urlString: string, unsubscribeUrl?: string | null): boolean {
  if (unsubscribeUrl && urlString === unsubscribeUrl) return true;
  try {
    const parsed = new URL(urlString);
    return parsed.pathname.startsWith('/-/u/');
  } catch {
    return urlString.includes('/-/u/');
  }
}

export function rewriteCampaignClickHtmlLinks(
  html: string,
  opts: {
    unsubscribeUrl?: string | null | undefined;
    resolveClickUrl: (targetUrl: string) => string | null;
  },
): string {
  return html.replace(/<a\b[^>]*>/gi, (anchorTag) =>
    anchorTag.replace(/((?:^|\s)href\s*=\s*)(?:"([^"]*)"|'([^']*)')/i, (attrMatch, prefix: string, dq?: string, sq?: string) => {
      const rawValue = dq ?? sq ?? '';
      const quote = dq !== undefined ? '"' : "'";
      const unescaped = unescapeHtmlAttr(rawValue).trim();
      if (!unescaped || unescaped === '#') return attrMatch;
      let normalized: string;
      try {
        const parsed = new URL(unescaped);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return attrMatch;
        normalized = parsed.toString();
      } catch {
        return attrMatch;
      }
      if (isUnsubscribeOrPreferenceHref(normalized, opts.unsubscribeUrl)) {
        return attrMatch;
      }
      const rewritten = opts.resolveClickUrl(normalized);
      if (!rewritten) return attrMatch;
      return `${prefix}${quote}${escapeHtmlAttr(rewritten)}${quote}`;
    }),
  );
}

export function rewriteCampaignClickTextLinks(
  text: string,
  opts: {
    unsubscribeUrl?: string | null | undefined;
    resolveClickUrl: (targetUrl: string) => string | null;
  },
): string {
  return text.replace(/https?:\/\/[^\s<>"')\]}]+/gi, (rawMatch) => {
    const trimmed = rawMatch.replace(/[.,;:!?]+$/, '');
    const suffix = rawMatch.slice(trimmed.length);
    for (const candidate of trimmed !== rawMatch ? [rawMatch, trimmed] : [rawMatch]) {
      let normalized: string;
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
        normalized = parsed.toString();
      } catch {
        continue;
      }
      if (isUnsubscribeOrPreferenceHref(normalized, opts.unsubscribeUrl)) {
        return rawMatch;
      }
      const rewritten = opts.resolveClickUrl(normalized);
      if (rewritten) {
        return candidate === trimmed ? `${rewritten}${suffix}` : rewritten;
      }
    }
    return rawMatch;
  });
}
