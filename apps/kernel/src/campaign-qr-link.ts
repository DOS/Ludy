// SPDX-License-Identifier: AGPL-3.0-only
// Public offline-to-online campaign QR resolver (#12630, Wave H4): GET /q/<code> resolves strictly to an
// org-owned internal Ludy route (/p/<slug>, /b/<slug>, /-/b/<org>/<slug>, or verified feedback route)
// with sanitized UTM parameters (utm_source=qr&utm_medium=offline&utm_campaign=<slug>) and counts
// non-automated daily scans with zero visitor IP/PII stored. Never redirects to an external origin.
import { sql } from 'kysely';
import {
  AFFILIATE_CODE_PATTERN,
  CAMPAIGN_QR_CODE_RE,
  CAMPAIGN_QR_LONG_DIGIT_RUN_RE,
  CAMPAIGN_QR_PLACEMENTS,
  CAMPAIGN_QR_TARGET_KINDS,
  CAMPAIGN_QR_UTM_CAMPAIGN_RE,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { isAutomated } from './public-edge.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';

export const CAMPAIGN_QR_HITS_PER_MINUTE = 120;

const ALLOWED_TARGET_PATH_BY_KIND: Readonly<Record<string, RegExp>> = {
  landing_page: /^\/p\/[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/,
  bio_page: /^\/b\/[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/,
  booking_page: /^\/-\/b\/[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/,
  feedback: /^\/(?:p|b)\/[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/,
};
const ALLOWED_PLACEMENTS = new Set<string>(CAMPAIGN_QR_PLACEMENTS);
const ALLOWED_TARGET_KINDS = new Set<string>(CAMPAIGN_QR_TARGET_KINDS);
const ALLOWED_FRAGMENTS = new Set<string>(['inquiry']);

interface CampaignQrResolveRow {
  code?: unknown;
  targetKind?: unknown;
  targetPath?: unknown;
  utmCampaign?: unknown;
  placement?: unknown;
  fragment?: unknown;
  affiliateCode?: unknown;
}

/**
 * Pure validator and URL builder for campaign QR redirects.
 * Guarantees verified internal Ludy paths only (rejecting external URLs, protocol-relative paths,
 * backslashes, path traversal, or control characters). For split-hosted deployments where `APP_URL`
 * differs from the API origin, `booking_page` (`/-/b/...`, an app screen) may be prefixed with the
 * validated `appOrigin`; `/p/` and `/b/` remain relative to the kernel origin.
 */
export function buildSafeCampaignQrRedirect(
  raw: CampaignQrResolveRow | null | undefined,
  appOrigin?: string,
): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const targetPath = typeof raw.targetPath === 'string' ? raw.targetPath : '';
  const targetKind = typeof raw.targetKind === 'string' ? raw.targetKind : '';
  const utmCampaign = typeof raw.utmCampaign === 'string' ? raw.utmCampaign : '';
  const placement = typeof raw.placement === 'string' ? raw.placement : '';
  const fragment = raw.fragment === null || raw.fragment === undefined ? null : typeof raw.fragment === 'string' ? raw.fragment : false;
  const rawAffiliateCode =
    raw.affiliateCode === null || raw.affiliateCode === undefined
      ? null
      : typeof raw.affiliateCode === 'string'
        ? raw.affiliateCode.trim().toUpperCase()
        : false;
  if (rawAffiliateCode === false) return null;
  if (rawAffiliateCode !== null && rawAffiliateCode !== '' && !AFFILIATE_CODE_PATTERN.test(rawAffiliateCode)) return null;

  if (!ALLOWED_TARGET_KINDS.has(targetKind)) return null;
  if (!ALLOWED_PLACEMENTS.has(placement)) return null;
  if (!CAMPAIGN_QR_UTM_CAMPAIGN_RE.test(utmCampaign) || CAMPAIGN_QR_LONG_DIGIT_RUN_RE.test(utmCampaign)) return null;
  if (fragment === false) return null;
  const pathPattern = ALLOWED_TARGET_PATH_BY_KIND[targetKind];
  if (
    !pathPattern ||
    !targetPath ||
    targetPath.startsWith('//') ||
    targetPath.includes('\\') ||
    targetPath.includes('..') ||
    /[\r\n\0]/.test(targetPath) ||
    !pathPattern.test(targetPath)
  ) {
    return null;
  }
  if (fragment !== null) {
    if (!ALLOWED_FRAGMENTS.has(fragment) || targetKind !== 'feedback' || !targetPath.startsWith('/b/')) {
      return null;
    }
  }

  const utmContent = targetKind === 'feedback' ? 'feedback' : placement;
  const params = new URLSearchParams({
    utm_source: 'qr',
    utm_medium: 'offline',
    utm_campaign: utmCampaign,
    utm_content: utmContent,
    ...(rawAffiliateCode ? { ctv: rawAffiliateCode } : {}),
  });
  const suffix = fragment !== null ? `#${fragment}` : '';
  const relativeUrl = `${targetPath}?${params.toString()}${suffix}`;

  try {
    const parsed = new URL(relativeUrl, 'https://ludy.invalid');
    if (parsed.origin !== 'https://ludy.invalid') return null;
    if (parsed.pathname !== targetPath) return null;
    const safeRelative = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (targetKind === 'booking_page' && appOrigin) {
      if (URL.canParse(appOrigin)) {
        const parsedOrigin = new URL(appOrigin);
        if ((parsedOrigin.protocol === 'https:' || parsedOrigin.protocol === 'http:') && parsedOrigin.origin === appOrigin) {
          return `${parsedOrigin.origin}${safeRelative}`;
        }
      }
    }
    return safeRelative;
  } catch {
    return null;
  }
}

export { isAutomated };

/**
 * Resolves a live active campaign QR code for an active, social-entitled org to a strictly
 * internal Ludy route with sanitized offline QR UTM parameters, incrementing the
 * privacy-preserving daily scan counter unless the request is automated.
 */
export async function campaignQrTarget(
  runtime: Runtime,
  code: string,
  userAgent: string | undefined,
  appOrigin?: string,
): Promise<string | null> {
  if (!CAMPAIGN_QR_CODE_RE.test(code)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'campaign_qr' }, code))) return null;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'social', kind: 'campaign_qr' }, code);
  if (!orgId) return null;
  const crmEntitled = runtime.installed('crm')
    ? await runtime.appEntitled(orgId, 'crm').catch(() => false)
    : false;
  const resolved = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ resolved: CampaignQrResolveRow | null }>`
      SELECT ludy_social.campaign_qr_resolve(${code}, ${!isAutomated(userAgent)}, ${crmEntitled}) AS resolved
    `.execute(db);
    return rows[0]?.resolved ?? null;
  });
  return buildSafeCampaignQrRedirect(resolved, appOrigin);
}
