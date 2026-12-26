// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Channel Attribution & UTM-to-Revenue Funnel Report contracts (#12390, Wave F4):
// shared source kinds, touch roles, strict UTM/referrer sanitizers (max 120 chars, zero HTML, zero control chars),
// formula-safe CSV serialization, and Zod schemas for report queries and Uy monthly brief results.
import { z } from 'zod';
import { sanitizeReferralCode, zReferralRoiSummary } from './crm-referrals.ts';
import { zCampaignQrOfflineAttribution } from './social-campaign-qr.ts';
import { zId } from './schemas.ts';

export const ATTRIBUTION_SOURCE_KINDS = [
  'landing_page',
  'bio_page',
  'web_chat',
  'email_campaign',
  'booking',
  'meta_ads',
  'social_inbox',
  'referral',
  'direct',
] as const;
export type AttributionSourceKind = (typeof ATTRIBUTION_SOURCE_KINDS)[number];

export const ATTRIBUTION_TOUCH_ROLES = ['first', 'last'] as const;
export type AttributionTouchRole = (typeof ATTRIBUTION_TOUCH_ROLES)[number];

export const ATTRIBUTION_MODELS = ['first', 'last'] as const;
export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];

export const ATTRIBUTION_DAYS = [30, 90, 365] as const;
export type AttributionDays = (typeof ATTRIBUTION_DAYS)[number];

export const ATTRIBUTION_BRIEF_AI_STATES = [
  'ok',
  'ai_off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
] as const;
export type AttributionBriefAiState = (typeof ATTRIBUTION_BRIEF_AI_STATES)[number];

export const ATTRIBUTION_UTM_MAX = 120;
export const ATTRIBUTION_SOURCE_REF_MAX = 120;
export const ATTRIBUTION_REFERRER_HOST_MAX = 253;
export const ATTRIBUTION_REPORT_MAX_ROWS = 200;
export const ATTRIBUTION_CLICK_ID_MAX = 256;
export const ATTRIBUTION_CLICK_ID_KINDS = ['fbclid', 'gclid', 'ttclid'] as const;
export type AttributionClickIdKind = (typeof ATTRIBUTION_CLICK_ID_KINDS)[number];

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const FORMULA_PREFIX_RE = /^[\t\r ]*[=+\-@\t\r]/;

/**
 * Sanitizes a single UTM parameter value (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`):
 * NFC-normalizes, strips control characters and HTML angle brackets (`<`, `>`), collapses whitespace,
 * and caps length at 120 characters. Returns `null` for empty or non-string values.
 */
export function sanitizeUtmValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, ATTRIBUTION_UTM_MAX);
}

/**
 * Sanitizes a source reference identifier (e.g., page slug, campaign ID, ad ID, form slug).
 * Strips control characters and HTML brackets and caps length at 120 characters.
 */
export function sanitizeSourceRefId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cc}+/gu, '')
    .replace(/[<>]/g, '')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, ATTRIBUTION_SOURCE_REF_MAX);
}

/**
 * Extracts and validates a bare lowercase hostname from either a full HTTP(S) URL or a raw hostname.
 * Strips paths, query parameters, fragments, ports, and credentials so no visitor PII is ever stored.
 */
export function sanitizeReferrerHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .normalize('NFC')
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  let host: string;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      host = url.hostname.toLowerCase();
    } catch {
      return null;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // Reject non-HTTP(S) schemes such as javascript:, data:, mailto:, file:, ftp:.
    return null;
  } else {
    host = trimmed.split('/')[0]?.split('?')[0]?.split('#')[0]?.split(':')[0]?.toLowerCase() ?? '';
  }
  host = host.replace(/\.$/, '');
  if (host.length === 0 || host.length > ATTRIBUTION_REFERRER_HOST_MAX) return null;
  if (host !== 'localhost' && !host.includes('.')) return null;
  return HOSTNAME_RE.test(host) ? host : null;
}

export interface PublicUtmFields {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  referrerHost: string | null;
  clickId?: string | null;
  clickIdKind?: AttributionClickIdKind | null;
}

export function sanitizePublicUtmPayload(input?: {
  utmSource?: unknown;
  utmMedium?: unknown;
  utmCampaign?: unknown;
  utmContent?: unknown;
  referrerHost?: unknown;
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
  utm_content?: unknown;
  referrer_host?: unknown;
  referrer?: unknown;
  clickId?: unknown;
  clickIdKind?: unknown;
  click_id?: unknown;
  click_id_kind?: unknown;
  fbclid?: unknown;
  gclid?: unknown;
  ttclid?: unknown;
} | null): PublicUtmFields {
  if (!input || typeof input !== 'object') {
    return {
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      referrerHost: null,
    };
  }
  const click = sanitizeClickIdPair(input);
  return {
    utmSource: sanitizeUtmValue(input.utmSource ?? input.utm_source),
    utmMedium: sanitizeUtmValue(input.utmMedium ?? input.utm_medium),
    utmCampaign: sanitizeUtmValue(input.utmCampaign ?? input.utm_campaign),
    utmContent: sanitizeUtmValue(input.utmContent ?? input.utm_content),
    referrerHost: sanitizeReferrerHost(input.referrerHost ?? input.referrer_host ?? input.referrer),
    ...(click.clickId && click.clickIdKind ? { clickId: click.clickId, clickIdKind: click.clickIdKind } : {}),
  };
}

export function hasAnyPublicUtm(utm: PublicUtmFields): boolean {
  return Boolean(
    utm.utmSource ||
      utm.utmMedium ||
      utm.utmCampaign ||
      utm.utmContent ||
      utm.referrerHost ||
      (utm.clickId && utm.clickIdKind),
  );
}

/**
 * Extracts sanitized UTM parameters and ad click IDs (`fbclid`, `gclid`, `ttclid`) from a URL's query string
 * and an optional Referer header. Ignores same-origin Referer headers (matching `ownHost` or the request URL's
 * hostname) so form POSTs never overwrite external referral attribution with the app's own host.
 */
export function extractUtmFromUrl(
  url: string | null | undefined,
  referrerHeader?: string | null | undefined,
  ownHost?: string | null | undefined,
): PublicUtmFields {
  let params: URLSearchParams | null = null;
  let derivedOwnHost: string | null = sanitizeReferrerHost(ownHost);
  if (typeof url === 'string' && url.length > 0) {
    try {
      const isAbsolute = url.startsWith('http://') || url.startsWith('https://');
      const parsed = isAbsolute ? new URL(url) : new URL(url, 'https://ludy.invalid');
      params = parsed.searchParams;
      if (!derivedOwnHost && isAbsolute) {
        derivedOwnHost = sanitizeReferrerHost(parsed.hostname);
      }
    } catch {
      params = null;
    }
  }
  const refFromHeader = sanitizeReferrerHost(referrerHeader);
  const effectiveRef =
    refFromHeader && derivedOwnHost && refFromHeader === derivedOwnHost
      ? null
      : refFromHeader;
  return sanitizePublicUtmPayload({
    utmSource: params?.get('utm_source'),
    utmMedium: params?.get('utm_medium'),
    utmCampaign: params?.get('utm_campaign'),
    utmContent: params?.get('utm_content'),
    referrerHost: effectiveRef ?? params?.get('referrer'),
    clickId: params?.get('click_id'),
    clickIdKind: params?.get('click_id_kind'),
    fbclid: params?.get('fbclid'),
    gclid: params?.get('gclid'),
    ttclid: params?.get('ttclid'),
  });
}

/**
 * Merges primary UTM/click-ID fields (e.g. body/hidden form inputs) with fallback fields (e.g. URL query / Referer header).
 */
export function mergePublicUtm(primary: PublicUtmFields, fallback: PublicUtmFields): PublicUtmFields {
  const click =
    primary.clickId && primary.clickIdKind
      ? { clickId: primary.clickId, clickIdKind: primary.clickIdKind }
      : fallback.clickId && fallback.clickIdKind
        ? { clickId: fallback.clickId, clickIdKind: fallback.clickIdKind }
        : null;
  return {
    utmSource: primary.utmSource ?? fallback.utmSource,
    utmMedium: primary.utmMedium ?? fallback.utmMedium,
    utmCampaign: primary.utmCampaign ?? fallback.utmCampaign,
    utmContent: primary.utmContent ?? fallback.utmContent,
    referrerHost: primary.referrerHost ?? fallback.referrerHost,
    ...(click ? click : {}),
  };
}

/**
 * Serializes sanitized UTM/click-ID fields (and optional validated referral code) for the transaction-local `ludy.public_utm` SQL GUC.
 * Returns an empty string when no UTM, click ID, referrer host, or referral code is present.
 */
export function serializePublicUtmGuc(utm: PublicUtmFields, referralCode?: string | null): string {
  const safeRef = sanitizeReferralCode(referralCode);
  if (!hasAnyPublicUtm(utm) && !safeRef) return '';
  return JSON.stringify({
    utm_source: utm.utmSource,
    utm_medium: utm.utmMedium,
    utm_campaign: utm.utmCampaign,
    utm_content: utm.utmContent,
    referrer_host: utm.referrerHost,
    ...(utm.clickId && utm.clickIdKind ? { click_id: utm.clickId, click_id_kind: utm.clickIdKind } : {}),
    ...(safeRef ? { referral_code: safeRef } : {}),
  });
}

/**
 * Neutralizes spreadsheet formula injection (OWASP CSV injection) and quotes a value per RFC 4180.
 * Any value starting with `=`, `+`, `-`, `@`, `\t`, or `\r` (even after leading spaces/tabs) is prefixed with `'`.
 */
export function neutralizeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const raw = String(value).replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  const safe = FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function sanitizeClickId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, '')
    .trim();
  if (cleaned.length === 0 || cleaned.length > ATTRIBUTION_CLICK_ID_MAX) return null;
  return /^[A-Za-z0-9._:/-]+$/.test(cleaned) ? cleaned : null;
}

export function sanitizeClickIdPair(input?: {
  clickId?: unknown;
  clickIdKind?: unknown;
  click_id?: unknown;
  click_id_kind?: unknown;
  fbclid?: unknown;
  gclid?: unknown;
  ttclid?: unknown;
} | null): { clickId: string | null; clickIdKind: AttributionClickIdKind | null } {
  if (!input || typeof input !== 'object') {
    return { clickId: null, clickIdKind: null };
  }
  const explicitKind = input.clickIdKind ?? input.click_id_kind;
  const explicitId = sanitizeClickId(input.clickId ?? input.click_id);
  if (
    explicitId &&
    typeof explicitKind === 'string' &&
    (ATTRIBUTION_CLICK_ID_KINDS as readonly string[]).includes(explicitKind)
  ) {
    return { clickId: explicitId, clickIdKind: explicitKind as AttributionClickIdKind };
  }
  const fb = sanitizeClickId(input.fbclid);
  if (fb) return { clickId: fb, clickIdKind: 'fbclid' };
  const g = sanitizeClickId(input.gclid);
  if (g) return { clickId: g, clickIdKind: 'gclid' };
  const tt = sanitizeClickId(input.ttclid);
  if (tt) return { clickId: tt, clickIdKind: 'ttclid' };
  return { clickId: null, clickIdKind: null };
}

export const zPublicUtmInputShape = {
  utmSource: z.string().max(300).nullable().optional(),
  utmMedium: z.string().max(300).nullable().optional(),
  utmCampaign: z.string().max(300).nullable().optional(),
  utmContent: z.string().max(300).nullable().optional(),
  referrerHost: z.string().max(512).nullable().optional(),
  utm_source: z.string().max(300).nullable().optional(),
  utm_medium: z.string().max(300).nullable().optional(),
  utm_campaign: z.string().max(300).nullable().optional(),
  utm_content: z.string().max(300).nullable().optional(),
  referrer_host: z.string().max(512).nullable().optional(),
  clickId: z.string().max(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
  click_id: z.string().max(256).nullable().optional(),
  click_id_kind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
  fbclid: z.string().max(256).nullable().optional(),
  gclid: z.string().max(256).nullable().optional(),
  ttclid: z.string().max(256).nullable().optional(),
} as const;

export const zAttributionRecordFromConversationInput = z.strictObject({
  conversationId: zId,
  partyId: zId,
});
export type AttributionRecordFromConversationInput = z.infer<typeof zAttributionRecordFromConversationInput>;

export const zAttributionRecordInput = z.strictObject({
  partyId: zId,
  sourceKind: z.enum(ATTRIBUTION_SOURCE_KINDS),
  sourceRefId: z.string().max(240).nullable().optional(),
  ...zPublicUtmInputShape,
  touchedAt: z.iso.datetime({ offset: true }).optional(),
});
export type AttributionRecordInput = z.infer<typeof zAttributionRecordInput>;

export const zAttributionReportQuery = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]).default(90),
  model: z.enum(ATTRIBUTION_MODELS).default('first'),
  sourceKind: z.enum(ATTRIBUTION_SOURCE_KINDS).optional(),
});
export type AttributionReportQuery = z.infer<typeof zAttributionReportQuery>;

export const zAttributionCurrencyRevenue = z.strictObject({
  currency: z.string().min(1).max(16),
  revenue: z.string(),
  wonDeals: z.number().int().nonnegative(),
});
export type AttributionCurrencyRevenue = z.infer<typeof zAttributionCurrencyRevenue>;

export const zAttributionCurrencySpend = z.strictObject({
  currency: z.string().min(1).max(16),
  spend: z.string(),
});
export type AttributionCurrencySpend = z.infer<typeof zAttributionCurrencySpend>;

export const zAttributionCurrencyRoas = z.strictObject({
  currency: z.string().min(1).max(16),
  roas: z.string().nullable(),
});
export type AttributionCurrencyRoas = z.infer<typeof zAttributionCurrencyRoas>;

export const zAttributionChannelRow = z.strictObject({
  sourceKind: z.enum(ATTRIBUTION_SOURCE_KINDS),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  leads: z.number().int().nonnegative(),
  deals: z.number().int().nonnegative(),
  wonDeals: z.number().int().nonnegative(),
  conversionPct: z.string(),
  revenueByCurrency: z.array(zAttributionCurrencyRevenue),
  adSpendByCurrency: z.array(zAttributionCurrencySpend),
  roasByCurrency: z.array(zAttributionCurrencyRoas),
});
export type AttributionChannelRow = z.infer<typeof zAttributionChannelRow>;

export const zAttributionReport = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]),
  model: z.enum(ATTRIBUTION_MODELS),
  from: z.string(),
  to: z.string(),
  hasConnectedAds: z.boolean(),
  totals: z.strictObject({
    leads: z.number().int().nonnegative(),
    deals: z.number().int().nonnegative(),
    wonDeals: z.number().int().nonnegative(),
    conversionPct: z.string(),
    revenueByCurrency: z.array(zAttributionCurrencyRevenue),
    adSpendByCurrency: z.array(zAttributionCurrencySpend),
  }),
  rows: z.array(zAttributionChannelRow),
  truncated: z.boolean(),
  referralRoi: zReferralRoiSummary.optional(),
  offlineQr: zCampaignQrOfflineAttribution.optional(),
});
export type AttributionReport = z.infer<typeof zAttributionReport>;

export const zAttributionBriefQuery = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]).default(30),
  model: z.enum(ATTRIBUTION_MODELS).default('first'),
  language: z.enum(['vi', 'en']).optional(),
});
export type AttributionBriefQuery = z.infer<typeof zAttributionBriefQuery>;

export const zAttributionBriefResult = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]),
  model: z.enum(ATTRIBUTION_MODELS),
  from: z.string(),
  to: z.string(),
  aiState: z.enum(ATTRIBUTION_BRIEF_AI_STATES),
  summary: z.string(),
  takeaways: z.array(z.string()),
  deterministicFallback: z.boolean(),
  generatedAt: z.string(),
});
export type AttributionBriefResult = z.infer<typeof zAttributionBriefResult>;

export interface AttributionCsvColumnHeaders {
  sourceKind: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  leads: string;
  deals: string;
  wonDeals: string;
  conversionPct: string;
  currency: string;
  revenue: string;
  adSpend: string;
  roas: string;
}

/**
 * Formats an attribution report into a formula-safe UTF-8 CSV (with BOM for Excel compatibility on Vietnamese text).
 * Rows with multiple currencies emit one CSV row per currency so distinct currencies are never summed together.
 */
export function buildAttributionReportCsv(
  report: AttributionReport,
  headers: AttributionCsvColumnHeaders,
  sourceKindLabel: (kind: AttributionSourceKind) => string,
): string {
  const headerLine = [
    headers.sourceKind,
    headers.utmSource,
    headers.utmMedium,
    headers.utmCampaign,
    headers.leads,
    headers.deals,
    headers.wonDeals,
    headers.conversionPct,
    headers.currency,
    headers.revenue,
    headers.adSpend,
    headers.roas,
  ]
    .map(neutralizeCsvCell)
    .join(',');

  const lines: string[] = [headerLine];
  for (const row of report.rows) {
    const currencies = Array.from(
      new Set([
        ...row.revenueByCurrency.map((r) => r.currency),
        ...row.adSpendByCurrency.map((s) => s.currency),
      ]),
    );
    const revMap = new Map(row.revenueByCurrency.map((r) => [r.currency, r.revenue]));
    const spendMap = new Map(row.adSpendByCurrency.map((s) => [s.currency, s.spend]));
    const roasMap = new Map(row.roasByCurrency.map((r) => [r.currency, r.roas]));
    const emittedCurrencies = currencies.length > 0 ? currencies : [''];
    for (const currency of emittedCurrencies) {
      lines.push(
        [
          sourceKindLabel(row.sourceKind),
          row.utmSource ?? '',
          row.utmMedium ?? '',
          row.utmCampaign ?? '',
          row.leads,
          row.deals,
          row.wonDeals,
          row.conversionPct,
          currency,
          currency ? (revMap.get(currency) ?? '0') : '0',
          currency ? (spendMap.get(currency) ?? '0') : '0',
          currency ? (roasMap.get(currency) ?? '') : '',
        ]
          .map(neutralizeCsvCell)
          .join(','),
      );
    }
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
