// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Wave 49B (Slice 165, #12811):
// Completed Contract Expiry & Renewal Alert Digest Drawer (30/60/90 Days).
// Zero React imports, zero LLM calls, ICT (Asia/Ho_Chi_Minh) calendar bucketing,
// Decimal money rollups, safe text neutralization, and confidential-doc exclusion by default.
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { formatOverdueMoney } from '../../lib/sign-overdue-followup.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';

type DecimalValue = InstanceType<typeof Decimal>;

export const EXPIRY_ALERT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const EXPIRY_ALERT_BUCKETS = ['urgent_30', 'upcoming_60', 'plan_90'] as const;

export type ExpiryAlertBucketKey = (typeof EXPIRY_ALERT_BUCKETS)[number];
export type ExpiryAlertBucketFilter = 'all' | ExpiryAlertBucketKey;
export type ExpiryAlertDigestLocale = 'vi' | 'en';

export interface ExpiryAlertCurrencyTotal {
  readonly currency: string;
  readonly total: string;
}

export interface ExpiryAlertDigestItem {
  readonly envelopeId: string;
  readonly title: string;
  readonly counterpartyName: string;
  readonly expiryDate: string;
  readonly daysUntilExpiry: number;
  readonly renewalNoticeDate: string | null;
  readonly daysUntilNotice: number | null;
  readonly autoRenew: boolean;
  readonly contractValue: string | null;
  readonly currency: string;
  readonly bucket: ExpiryAlertBucketKey;
  readonly isConfidential: boolean;
  readonly pendingObligationCount: number;
  readonly overdueObligationCount: number;
}

export interface ExpiryAlertBucketSummary {
  readonly bucket: ExpiryAlertBucketKey;
  readonly maxDays: 30 | 60 | 90;
  readonly items: readonly ExpiryAlertDigestItem[];
  readonly count: number;
  readonly confidentialCount: number;
  readonly shareableCount: number;
  readonly totalsByCurrency: readonly ExpiryAlertCurrencyTotal[];
  readonly shareableTotalsByCurrency: readonly ExpiryAlertCurrencyTotal[];
}

export interface ExpiryAlertDigest {
  readonly todayYmd: string;
  readonly timeZone: typeof EXPIRY_ALERT_TIME_ZONE;
  readonly items: readonly ExpiryAlertDigestItem[];
  readonly buckets: Readonly<Record<ExpiryAlertBucketKey, ExpiryAlertBucketSummary>>;
  readonly totalCount: number;
  readonly confidentialCount: number;
  readonly shareableCount: number;
  readonly alreadyExpiredCount: number;
  readonly beyondWindowCount: number;
  readonly totalsByCurrency: readonly ExpiryAlertCurrencyTotal[];
  readonly shareableTotalsByCurrency: readonly ExpiryAlertCurrencyTotal[];
}

export interface BuildExpiryAlertDigestOptions {
  readonly todayYmd?: string | null | undefined;
  readonly now?: Date | undefined;
}

export interface FormatExpiryAlertDigestTextOptions {
  readonly locale: ExpiryAlertDigestLocale;
  readonly bucket?: ExpiryAlertBucketFilter | undefined;
  readonly includeConfidential?: boolean | undefined;
  readonly orgName?: string | null | undefined;
  readonly truncated?: boolean | undefined;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

const BUCKET_MAX_DAYS: Readonly<Record<ExpiryAlertBucketKey, 30 | 60 | 90>> = {
  urgent_30: 30,
  upcoming_60: 60,
  plan_90: 90,
};

/**
 * Neutralizes control characters, invisible formatting/bidi characters, line breaks, and curly braces
 * so untrusted titles or counterparty names cannot inject formatting or placeholders into Zalo/Email digests.
 */
export function sanitizeExpiryDigestText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function parseValidYmd(raw: string | null | undefined): { y: number; m: number; d: number; ymd: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d, ymd: trimmed };
}

/**
 * Resolves the anchor calendar date (`YYYY-MM-DD`) in Vietnam ICT (`Asia/Ho_Chi_Minh`).
 * Uses `todayYmd` when it is a valid ISO calendar date, otherwise formats `now` in ICT.
 */
export function resolveIctTodayYmd(todayYmd?: string | null | undefined, now: Date = new Date()): string {
  const valid = parseValidYmd(todayYmd);
  if (valid) return valid.ymd;

  const safeDate = Number.isNaN(now.getTime()) ? new Date(0) : now;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: EXPIRY_ALERT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(safeDate);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** Exact calendar day difference (`targetYmd - anchorYmd`). */
export function diffIctYmdDays(targetYmd: string, anchorYmd: string): number | null {
  const target = parseValidYmd(targetYmd);
  const anchor = parseValidYmd(anchorYmd);
  if (!target || !anchor) return null;
  const targetMs = Date.UTC(target.y, target.m - 1, target.d);
  const anchorMs = Date.UTC(anchor.y, anchor.m - 1, anchor.d);
  return Math.round((targetMs - anchorMs) / MS_PER_DAY);
}

/** Formats `YYYY-MM-DD` as `DD/MM/YYYY` for VI and `YYYY-MM-DD` for EN. */
export function formatExpiryYmdDisplay(ymd: string, locale: ExpiryAlertDigestLocale): string {
  const parsed = parseValidYmd(ymd);
  if (!parsed) return ymd;
  if (locale === 'en') return parsed.ymd;
  return `${String(parsed.d).padStart(2, '0')}/${String(parsed.m).padStart(2, '0')}/${String(parsed.y).padStart(4, '0')}`;
}

/** Maps a non-negative `daysUntilExpiry` (0..90) into its 30/60/90-day bucket, or null if outside 0..90. */
export function classifyExpiryAlertBucket(daysUntilExpiry: number): ExpiryAlertBucketKey | null {
  if (!Number.isFinite(daysUntilExpiry) || daysUntilExpiry < 0 || daysUntilExpiry > 90) {
    return null;
  }
  if (daysUntilExpiry <= 30) return 'urgent_30';
  if (daysUntilExpiry <= 60) return 'upcoming_60';
  return 'plan_90';
}

function parseDecimalAmount(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function normalizeCurrency(raw: string | null | undefined): string {
  const trimmed = raw?.trim().toUpperCase();
  return trimmed && trimmed.length > 0 ? trimmed : 'VND';
}

function canonicalAmount(dec: DecimalValue, currency: string): string {
  if (currency === 'VND' && dec.isInteger()) return dec.toFixed(0);
  if (currency !== 'VND' && dec.decimalPlaces() <= 2) return dec.toFixed(2);
  return dec.toFixed();
}

/** Sums contract values per currency via Decimal (VND first, then alphabetical). Blank amounts are skipped. */
export function sumExpiryItemsByCurrency(
  items: readonly ExpiryAlertDigestItem[],
): ExpiryAlertCurrencyTotal[] {
  const totals = new Map<string, DecimalValue>();
  for (const item of items) {
    const dec = parseDecimalAmount(item.contractValue);
    if (!dec) continue;
    totals.set(item.currency, (totals.get(item.currency) ?? new Decimal(0)).plus(dec));
  }
  return Array.from(totals.entries())
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === 'VND') return -1;
      if (b === 'VND') return 1;
      return a.localeCompare(b);
    })
    .map(([currency, dec]) => ({ currency, total: canonicalAmount(dec, currency) }));
}

export function formatExpiryCurrencyTotals(
  totals: readonly ExpiryAlertCurrencyTotal[],
  locale: ExpiryAlertDigestLocale,
  fallback: string,
): string {
  if (totals.length === 0) return fallback;
  return totals.map((entry) => formatOverdueMoney(entry.total, entry.currency, locale)).join(' + ');
}

function compareDigestItems(a: ExpiryAlertDigestItem, b: ExpiryAlertDigestItem): number {
  if (a.daysUntilExpiry !== b.daysUntilExpiry) return a.daysUntilExpiry - b.daysUntilExpiry;
  const noticeA = a.renewalNoticeDate ?? '9999-12-31';
  const noticeB = b.renewalNoticeDate ?? '9999-12-31';
  if (noticeA !== noticeB) return noticeA < noticeB ? -1 : 1;
  const titleCmp = a.title.localeCompare(b.title);
  if (titleCmp !== 0) return titleCmp;
  return a.envelopeId.localeCompare(b.envelopeId);
}

/**
 * Buckets active completed contracts expiring within 0..90 ICT calendar days into
 * 30-day (`urgent_30`), 60-day (`upcoming_60`), and 90-day (`plan_90`) groups.
 * Non-completed, superseded, or dismissed records are excluded; duplicates are removed by envelope id.
 */
export function buildExpiryAlertDigest(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options?: BuildExpiryAlertDigestOptions,
): ExpiryAlertDigest {
  const todayYmd = resolveIctTodayYmd(options?.todayYmd, options?.now);
  const seen = new Set<string>();
  const allItems: ExpiryAlertDigestItem[] = [];
  let alreadyExpiredCount = 0;
  let beyondWindowCount = 0;

  for (const entry of renewals ?? []) {
    const envelopeId = entry.envelope.id.trim();
    if (!envelopeId || seen.has(envelopeId)) continue;
    seen.add(envelopeId);

    if (entry.envelope.status !== 'completed') continue;
    if (entry.obligation.status === 'dismissed') continue;
    if (
      (entry.obligation.supersededByEnvelopeId && entry.obligation.supersededByEnvelopeId.trim().length > 0) ||
      (entry.obligation.supersededAt && entry.obligation.supersededAt.trim().length > 0)
    ) {
      continue;
    }

    const expiryParsed = parseValidYmd(entry.obligation.expiryDate);
    if (!expiryParsed) continue;

    const daysUntilExpiry = diffIctYmdDays(expiryParsed.ymd, todayYmd);
    if (daysUntilExpiry === null) continue;
    if (daysUntilExpiry < 0) {
      alreadyExpiredCount += 1;
      continue;
    }
    if (daysUntilExpiry > 90) {
      beyondWindowCount += 1;
      continue;
    }

    const bucket = classifyExpiryAlertBucket(daysUntilExpiry);
    if (!bucket) continue;

    const noticeDays = entry.obligation.renewalNoticeDays;
    const noticeParsed =
      typeof noticeDays === 'number' && Number.isFinite(noticeDays) && noticeDays > 0
        ? parseValidYmd(entry.renewalNoticeDate)
        : null;
    const renewalNoticeDate = noticeParsed ? noticeParsed.ymd : null;
    const daysUntilNotice = renewalNoticeDate ? diffIctYmdDays(renewalNoticeDate, todayYmd) : null;

    const currency = normalizeCurrency(entry.obligation.currency);
    const amountDec = parseDecimalAmount(entry.obligation.contractValue);
    const contractValue = amountDec ? canonicalAmount(amountDec, currency) : null;

    allItems.push({
      envelopeId,
      title: sanitizeExpiryDigestText(entry.envelope.title) || 'Document',
      counterpartyName: sanitizeExpiryDigestText(entry.obligation.counterpartyName),
      expiryDate: expiryParsed.ymd,
      daysUntilExpiry,
      renewalNoticeDate,
      daysUntilNotice,
      autoRenew: Boolean(entry.obligation.autoRenew),
      contractValue,
      currency,
      bucket,
      isConfidential: isConfidentialSignSourceKind(entry.envelope.sourceKind),
      pendingObligationCount: Math.max(0, Math.trunc(entry.pendingObligationCount || 0)),
      overdueObligationCount: Math.max(0, Math.trunc(entry.overdueObligationCount || 0)),
    });
  }

  allItems.sort(compareDigestItems);

  const buildBucketSummary = (bucketKey: ExpiryAlertBucketKey): ExpiryAlertBucketSummary => {
    const bucketItems = allItems.filter((item) => item.bucket === bucketKey);
    const shareable = bucketItems.filter((item) => !item.isConfidential);
    return {
      bucket: bucketKey,
      maxDays: BUCKET_MAX_DAYS[bucketKey],
      items: bucketItems,
      count: bucketItems.length,
      confidentialCount: bucketItems.length - shareable.length,
      shareableCount: shareable.length,
      totalsByCurrency: sumExpiryItemsByCurrency(bucketItems),
      shareableTotalsByCurrency: sumExpiryItemsByCurrency(shareable),
    };
  };

  const buckets: Record<ExpiryAlertBucketKey, ExpiryAlertBucketSummary> = {
    urgent_30: buildBucketSummary('urgent_30'),
    upcoming_60: buildBucketSummary('upcoming_60'),
    plan_90: buildBucketSummary('plan_90'),
  };

  const shareableAll = allItems.filter((item) => !item.isConfidential);

  return {
    todayYmd,
    timeZone: EXPIRY_ALERT_TIME_ZONE,
    items: allItems,
    buckets,
    totalCount: allItems.length,
    confidentialCount: allItems.length - shareableAll.length,
    shareableCount: shareableAll.length,
    alreadyExpiredCount,
    beyondWindowCount,
    totalsByCurrency: sumExpiryItemsByCurrency(allItems),
    shareableTotalsByCurrency: sumExpiryItemsByCurrency(shareableAll),
  };
}

function bucketHeadingForDigest(bucket: ExpiryAlertBucketKey, locale: ExpiryAlertDigestLocale): string {
  if (locale === 'en') {
    if (bucket === 'urgent_30') return '[0-30 days - Urgent]';
    if (bucket === 'upcoming_60') return '[31-60 days - Upcoming]';
    return '[61-90 days - Plan ahead]';
  }
  if (bucket === 'urgent_30') return '[0-30 ngày - Khẩn cấp]';
  if (bucket === 'upcoming_60') return '[31-60 ngày - Sắp tới]';
  return '[61-90 ngày - Lên kế hoạch]';
}

function formatDigestItemLine(
  item: ExpiryAlertDigestItem,
  locale: ExpiryAlertDigestLocale,
): string {
  const dateDisplay = formatExpiryYmdDisplay(item.expiryDate, locale);
  const title = sanitizeExpiryDigestText(item.title) || (locale === 'en' ? 'Document' : 'Hợp đồng');
  const counterparty = sanitizeExpiryDigestText(item.counterpartyName);
  const valueText =
    item.contractValue !== null
      ? formatOverdueMoney(item.contractValue, item.currency, locale)
      : null;

  if (locale === 'en') {
    const daysText =
      item.daysUntilExpiry === 0
        ? 'expires today'
        : `${String(item.daysUntilExpiry)}d left`;
    const parts = [`- [${dateDisplay} | ${daysText}] "${title}"`];
    if (counterparty) parts.push(`Party: ${counterparty}`);
    if (valueText) parts.push(`Value: ${valueText}`);
    if (item.renewalNoticeDate) {
      parts.push(`Notice by: ${formatExpiryYmdDisplay(item.renewalNoticeDate, locale)}`);
    }
    if (item.autoRenew) parts.push('Auto-renews');
    return parts.join(' | ');
  }

  const daysText =
    item.daysUntilExpiry === 0
      ? 'hết hạn hôm nay'
      : `còn ${String(item.daysUntilExpiry)} ngày`;
  const parts = [`- [${dateDisplay} | ${daysText}] "${title}"`];
  if (counterparty) parts.push(`Đối tác: ${counterparty}`);
  if (valueText) parts.push(`Giá trị: ${valueText}`);
  if (item.renewalNoticeDate) {
    parts.push(`Báo gia hạn trước: ${formatExpiryYmdDisplay(item.renewalNoticeDate, locale)}`);
  }
  if (item.autoRenew) parts.push('Tự gia hạn');
  return parts.join(' | ');
}

/**
 * Formats a deterministic, ready-to-paste VI or EN internal Zalo/Email owner digest.
 * Excludes confidential `hr_contract` and `meeting_minutes` details by default (`includeConfidential = false`),
 * appending only a safe count-only footnote when confidential contracts were omitted.
 */
export function buildExpiryAlertDigestText(
  digest: ExpiryAlertDigest,
  options: FormatExpiryAlertDigestTextOptions,
): string {
  const { locale, bucket = 'all', includeConfidential = false, orgName, truncated = false } = options;
  const selectedBuckets: readonly ExpiryAlertBucketKey[] =
    bucket === 'all' ? EXPIRY_ALERT_BUCKETS : [bucket];

  const visibleItemsByBucket = selectedBuckets.map((key) => {
    const summary = digest.buckets[key];
    const items = includeConfidential
      ? summary.items
      : summary.items.filter((item) => !item.isConfidential);
    const omittedConfidential = includeConfidential ? 0 : summary.confidentialCount;
    return { key, items, omittedConfidential };
  });

  const totalIncluded = visibleItemsByBucket.reduce((sum, entry) => sum + entry.items.length, 0);
  const totalOmittedConfidential = visibleItemsByBucket.reduce(
    (sum, entry) => sum + entry.omittedConfidential,
    0,
  );

  if (totalIncluded === 0 && totalOmittedConfidential === 0) {
    return '';
  }

  const cleanOrg = sanitizeExpiryDigestText(orgName);
  const dateDisplay = formatExpiryYmdDisplay(digest.todayYmd, locale);
  const lines: string[] = [];

  if (locale === 'en') {
    const scopeLabel =
      bucket === 'all'
        ? '30/60/90 days'
        : bucket === 'urgent_30'
          ? '0-30 days'
          : bucket === 'upcoming_60'
            ? '31-60 days'
            : '61-90 days';
    lines.push(
      `[Ludy eSign] Contract Expiry & Renewal Digest (${scopeLabel})${cleanOrg ? ` - ${cleanOrg}` : ''}`,
    );
    lines.push(`Date (ICT): ${dateDisplay} | Contracts in digest: ${String(totalIncluded)}`);
  } else {
    const scopeLabel =
      bucket === 'all'
        ? '30/60/90 ngày'
        : bucket === 'urgent_30'
          ? '0-30 ngày'
          : bucket === 'upcoming_60'
            ? '31-60 ngày'
            : '61-90 ngày';
    lines.push(
      `[Ludy eSign] Bản tin hợp đồng sắp hết hạn (${scopeLabel})${cleanOrg ? ` - ${cleanOrg}` : ''}`,
    );
    lines.push(`Ngày (ICT): ${dateDisplay} | Hợp đồng trong bản tin: ${String(totalIncluded)}`);
  }

  for (const section of visibleItemsByBucket) {
    if (section.items.length === 0) continue;
    const totals = sumExpiryItemsByCurrency(section.items);
    const totalSuffix =
      totals.length > 0
        ? ` | ${locale === 'en' ? 'Total' : 'Tổng'}: ${formatExpiryCurrencyTotals(totals, locale, '')}`
        : '';
    lines.push('');
    lines.push(
      `${bucketHeadingForDigest(section.key, locale)} (${String(section.items.length)})${totalSuffix}`,
    );
    for (const item of section.items) {
      lines.push(formatDigestItemLine(item, locale));
    }
  }

  if (totalOmittedConfidential > 0) {
    lines.push('');
    lines.push(
      locale === 'en'
        ? `Note: ${String(totalOmittedConfidential)} confidential HR contract or meeting minutes omitted by default. Review directly in Ludy eSign.`
        : `Lưu ý: Đã mặc định ẩn ${String(totalOmittedConfidential)} hợp đồng nhân sự hoặc biên bản họp bảo mật. Vui lòng xem trực tiếp trong Ludy eSign.`,
    );
  }

  if (truncated) {
    lines.push(
      locale === 'en'
        ? 'Note: Digest covers the first 100 loaded renewal records.'
        : 'Lưu ý: Bản tin chỉ tổng hợp 100 hồ sơ gia hạn đầu tiên được tải.',
    );
  }

  lines.push('');
  lines.push(
    locale === 'en'
      ? 'Internal summary only. Review before sharing on Zalo or Email.'
      : 'Bản tin nội bộ chỉ để sao chép. Vui lòng rà soát trước khi gửi qua Zalo hoặc Email.',
  );

  return lines.join('\n');
}
