// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 39B / Slice 113 (#12007): pure deterministic Contract Renewal Register CSV (Excel)
// and RFC 5545 Calendar (.ics) formatters. Zero external dependencies, zero JS float money math,
// strict spreadsheet formula-injection neutralization, and default confidentiality exclusion for
// hr_contract and meeting_minutes envelopes.

export const RENEWAL_EXPORT_UTF8_BOM = '\uFEFF';

export const CONFIDENTIAL_RENEWAL_SOURCE_KINDS = ['hr_contract', 'meeting_minutes'] as const;
export type ConfidentialRenewalSourceKind = (typeof CONFIDENTIAL_RENEWAL_SOURCE_KINDS)[number];

export type RenewalExportLocale = 'vi' | 'en';

export interface RenewalExportItem {
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus?: string | null | undefined;
  sourceKind?: string | null | undefined;
  obligationStatus?: string | null | undefined;
  supersededByEnvelopeId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
  effectiveDate?: string | null | undefined;
  expiryDate?: string | null | undefined;
  renewalNoticeDate?: string | null | undefined;
  renewalNoticeDays?: number | null | undefined;
  autoRenew?: boolean | null | undefined;
  contractValue?: string | null | undefined;
  currency?: string | null | undefined;
  pendingObligationCount?: number | null | undefined;
  overdueObligationCount?: number | null | undefined;
  nextObligationDueDate?: string | null | undefined;
}

export interface RenewalExportFilterOptions {
  /**
   * Confidential HR contracts (`hr_contract`) and meeting minutes (`meeting_minutes`) are excluded
   * from exported files by default. Pass `true` only when the caller is explicitly permitted.
   */
  includeConfidential?: boolean | undefined;
}

export interface RenewalExportFilterResult {
  items: RenewalExportItem[];
  excludedConfidentialCount: number;
  skippedInactiveCount: number;
}

export interface RenewalRegisterCsvOptions extends RenewalExportFilterOptions {
  locale?: RenewalExportLocale | undefined;
}

export interface RenewalCalendarIcsOptions extends RenewalExportFilterOptions {
  locale?: RenewalExportLocale | undefined;
  now?: Date | undefined;
  /**
   * Optional `YYYY-MM-DD` anchor date. When set, events dated before `todayYmd` are omitted from
   * `.ics` exports and urgent events within `alarmDaysBefore` days receive an adjusted upcoming
   * reminder trigger.
   */
  todayYmd?: string | undefined;
  /** Reminder lead time in days before each notice/expiry event (default 7 -> `-P7D`). */
  alarmDaysBefore?: number | undefined;
}

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const MAX_ICS_LINE_OCTETS = 75;
const DEFAULT_ALARM_DAYS_BEFORE = 7;
const MS_PER_DAY = 86_400_000;
const UTF8 = new TextEncoder();

export function isConfidentialRenewalSourceKind(
  sourceKind: string | null | undefined,
): sourceKind is ConfidentialRenewalSourceKind {
  return sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
}

function isInactiveRenewal(item: RenewalExportItem): boolean {
  if (item.supersededByEnvelopeId && item.supersededByEnvelopeId.trim().length > 0) return true;
  if (item.obligationStatus === 'dismissed') return true;
  const status = item.envelopeStatus;
  return status === 'voided' || status === 'declined' || status === 'expired';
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

function validYmd(raw: string | null | undefined): string | null {
  return parseValidYmd(raw)?.ymd ?? null;
}

function resolveActionableNoticeDate(item: RenewalExportItem): string | null {
  const days = item.renewalNoticeDays;
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return null;
  return validYmd(item.renewalNoticeDate);
}

function normalizeCurrency(raw: string | null | undefined): string {
  const trimmed = raw?.trim().toUpperCase();
  return trimmed && trimmed.length > 0 ? trimmed : 'VND';
}

/**
 * Pure string-based canonical decimal normalizer for money amounts (never uses JS floating-point math).
 * Returns empty string for blank or non-decimal values.
 */
export function formatRenewalDecimalString(
  raw: string | null | undefined,
  currency: string | null | undefined,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return '';

  const rawSign = match[1] ?? '';
  const rawInt = match[2] ?? '0';
  const rawFrac = match[3] ?? '';

  const intPart = rawInt.replace(/^0+(?=\d)/, '');
  const trimmedFrac = rawFrac.replace(/0+$/, '');
  const isZero = intPart === '0' && trimmedFrac.length === 0;
  const sign = rawSign === '-' && !isZero ? '-' : '';
  const curr = normalizeCurrency(currency);

  if (curr === 'VND') {
    return trimmedFrac.length === 0 ? `${sign}${intPart}` : `${sign}${intPart}.${trimmedFrac}`;
  }
  if (trimmedFrac.length === 0) return `${sign}${intPart}.00`;
  if (trimmedFrac.length === 1) return `${sign}${intPart}.${trimmedFrac}0`;
  return `${sign}${intPart}.${trimmedFrac}`;
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR prefixes on raw or trimStart)
 * and applies RFC 4180 CSV quoting.
 */
export function sanitizeRenewalCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Filters, deduplicates, and deterministically sorts renewal items for export.
 * Excludes confidential `hr_contract` and `meeting_minutes` envelopes by default.
 */
export function filterExportableRenewalItems(
  items: readonly RenewalExportItem[] | null | undefined,
  options: RenewalExportFilterOptions = {},
): RenewalExportFilterResult {
  const includeConfidential = options.includeConfidential === true;
  const seen = new Set<string>();
  const filtered: RenewalExportItem[] = [];
  let excludedConfidentialCount = 0;
  let skippedInactiveCount = 0;

  for (const item of items ?? []) {
    const id = item.envelopeId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    if (!includeConfidential && isConfidentialRenewalSourceKind(item.sourceKind)) {
      excludedConfidentialCount += 1;
      continue;
    }
    if (isInactiveRenewal(item)) {
      skippedInactiveCount += 1;
      continue;
    }
    filtered.push(item);
  }

  filtered.sort((a, b) => {
    const dateA = resolveActionableNoticeDate(a) ?? validYmd(a.expiryDate) ?? '9999-12-31';
    const dateB = resolveActionableNoticeDate(b) ?? validYmd(b.expiryDate) ?? '9999-12-31';
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const byTitle = a.envelopeTitle.trim().localeCompare(b.envelopeTitle.trim());
    if (byTitle !== 0) return byTitle;
    return a.envelopeId.localeCompare(b.envelopeId);
  });

  return {
    items: filtered,
    excludedConfidentialCount,
    skippedInactiveCount,
  };
}

function statusLabel(status: string | null | undefined, locale: RenewalExportLocale): string {
  if (!status) return '';
  if (locale === 'en') return status;
  switch (status) {
    case 'confirmed':
      return 'Đã xác nhận';
    case 'proposed':
      return 'Chờ xác nhận';
    case 'draft':
      return 'Nháp';
    case 'completed':
      return 'Hoàn tất';
    default:
      return status;
  }
}

/**
 * Builds an Excel-ready UTF-8 (with BOM) formula-safe CSV Contract Renewal Register.
 * Excludes confidential `hr_contract` and `meeting_minutes` envelopes by default.
 */
export function buildRenewalRegisterCsv(
  items: readonly RenewalExportItem[] | null | undefined,
  options: RenewalRegisterCsvOptions = {},
): string {
  const locale: RenewalExportLocale = options.locale === 'en' ? 'en' : 'vi';
  const { items: exportable } = filterExportableRenewalItems(items, options);

  const headers =
    locale === 'en'
      ? [
          'Envelope ID',
          'Contract Title',
          'Counterparty',
          'Effective Date',
          'Renewal Notice Date',
          'Expiry Date',
          'Notice Days',
          'Auto-Renew',
          'Contract Value',
          'Currency',
          'Status',
          'Pending Obligations',
          'Overdue Obligations',
          'Next Obligation Due',
        ]
      : [
          'Mã hồ sơ',
          'Tên hợp đồng',
          'Đối tác',
          'Ngày hiệu lực',
          'Hạn báo gia hạn',
          'Ngày hết hạn',
          'Số ngày báo trước',
          'Tự động gia hạn',
          'Giá trị hợp đồng',
          'Loại tiền',
          'Trạng thái',
          'Nghĩa vụ chờ xử lý',
          'Nghĩa vụ quá hạn',
          'Hạn nghĩa vụ tiếp theo',
        ];

  const lines: string[] = [headers.map(sanitizeRenewalCsvCell).join(',')];

  for (const item of exportable) {
    const currency = normalizeCurrency(item.currency);
    const noticeDate = resolveActionableNoticeDate(item) ?? '';
    const noticeDays =
      typeof item.renewalNoticeDays === 'number' && Number.isFinite(item.renewalNoticeDays) && item.renewalNoticeDays > 0
        ? String(Math.trunc(item.renewalNoticeDays))
        : '';
    const autoRenewText =
      locale === 'en'
        ? item.autoRenew
          ? 'Yes'
          : 'No'
        : item.autoRenew
          ? 'Có'
          : 'Không';
    const pendingCount =
      typeof item.pendingObligationCount === 'number' && Number.isFinite(item.pendingObligationCount)
        ? String(Math.max(0, Math.trunc(item.pendingObligationCount)))
        : '0';
    const overdueCount =
      typeof item.overdueObligationCount === 'number' && Number.isFinite(item.overdueObligationCount)
        ? String(Math.max(0, Math.trunc(item.overdueObligationCount)))
        : '0';

    const row = [
      item.envelopeId.trim(),
      item.envelopeTitle.trim(),
      item.counterpartyName?.trim() ?? '',
      validYmd(item.effectiveDate) ?? '',
      noticeDate,
      validYmd(item.expiryDate) ?? '',
      noticeDays,
      autoRenewText,
      formatRenewalDecimalString(item.contractValue, currency),
      currency,
      statusLabel(item.obligationStatus ?? item.envelopeStatus, locale),
      pendingCount,
      overdueCount,
      validYmd(item.nextObligationDueDate) ?? '',
    ];
    lines.push(row.map(sanitizeRenewalCsvCell).join(','));
  }

  return `${RENEWAL_EXPORT_UTF8_BOM}${lines.join('\r\n')}`;
}

/**
 * RFC 5545 section 3.3.11 TEXT escaping: backslash, semicolon, comma, and line breaks;
 * strips control characters (other than tab) and Unicode line/paragraph separators.
 */
export function escapeRenewalIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/[\u2028\u2029]/g, ' ')
    .replace(/\p{Cc}/gu, (c) => (c === '\t' ? c : ''));
}

/**
 * RFC 5545 section 3.1 line folding at 75 UTF-8 octets without splitting multi-byte code points.
 */
export function foldRenewalIcsLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let octets = 0;
  for (const ch of line) {
    const size = UTF8.encode(ch).length;
    if (octets + size > MAX_ICS_LINE_OCTETS) {
      out.push(current);
      current = ' ';
      octets = 1;
    }
    current += ch;
    octets += size;
  }
  out.push(current);
  return out.join('\r\n');
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function icsUtcStamp(date: Date): string {
  const valid = Number.isNaN(date.getTime()) ? new Date(0) : date;
  return (
    `${String(valid.getUTCFullYear()).padStart(4, '0')}${pad2(valid.getUTCMonth() + 1)}${pad2(valid.getUTCDate())}` +
    `T${pad2(valid.getUTCHours())}${pad2(valid.getUTCMinutes())}${pad2(valid.getUTCSeconds())}Z`
  );
}

function nextDayIcsDate(ymd: string): string | null {
  const parsed = parseValidYmd(ymd);
  if (!parsed) return null;
  const next = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d) + MS_PER_DAY);
  return `${String(next.getUTCFullYear()).padStart(4, '0')}${pad2(next.getUTCMonth() + 1)}${pad2(next.getUTCDate())}`;
}

function sanitizeUidToken(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9_-]/g, '');
  return clean || 'renewal';
}

function buildEventDescription(item: RenewalExportItem, locale: RenewalExportLocale): string {
  const lines: string[] = [];
  const counterparty = item.counterpartyName?.trim() ?? '';
  const currency = normalizeCurrency(item.currency);
  const value = formatRenewalDecimalString(item.contractValue, currency);
  const expiry = validYmd(item.expiryDate);
  const notice = resolveActionableNoticeDate(item);

  if (locale === 'en') {
    if (counterparty) lines.push(`Counterparty: ${counterparty}`);
    if (value) lines.push(`Contract value: ${value} ${currency}`);
    if (notice) lines.push(`Renewal notice deadline: ${notice}`);
    if (expiry) lines.push(`Expiry date: ${expiry}`);
    lines.push(`Auto-renew: ${item.autoRenew ? 'Yes' : 'No'}`);
    lines.push(`Envelope ID: ${item.envelopeId.trim()}`);
  } else {
    if (counterparty) lines.push(`Đối tác: ${counterparty}`);
    if (value) lines.push(`Giá trị hợp đồng: ${value} ${currency}`);
    if (notice) lines.push(`Hạn báo gia hạn: ${notice}`);
    if (expiry) lines.push(`Ngày hết hạn: ${expiry}`);
    lines.push(`Tự động gia hạn: ${item.autoRenew ? 'Có' : 'Không'}`);
    lines.push(`Mã hồ sơ: ${item.envelopeId.trim()}`);
  }

  return lines.join('\n');
}

function diffYmdDays(targetYmd: string, anchorYmd: string): number | null {
  const target = parseValidYmd(targetYmd);
  const anchor = parseValidYmd(anchorYmd);
  if (!target || !anchor) return null;
  const targetMs = Date.UTC(target.y, target.m - 1, target.d);
  const anchorMs = Date.UTC(anchor.y, anchor.m - 1, anchor.d);
  return Math.round((targetMs - anchorMs) / MS_PER_DAY);
}

const ALARM_URGENT_OFFSET_MS = 15 * 60_000;

function resolveAlarmTriggerLine(
  ymd: string,
  alarmDaysBefore: number,
  todayYmd: string | null,
  now: Date,
): string | null {
  if (alarmDaysBefore <= 0) return null;
  if (!todayYmd) return `TRIGGER:-P${String(alarmDaysBefore)}D`;
  const daysUntil = diffYmdDays(ymd, todayYmd);
  if (daysUntil === null || daysUntil > alarmDaysBefore) {
    return `TRIGGER:-P${String(alarmDaysBefore)}D`;
  }
  const baseMs = Number.isNaN(now.getTime()) ? 0 : now.getTime();
  return `TRIGGER;VALUE=DATE-TIME:${icsUtcStamp(new Date(baseMs + ALARM_URGENT_OFFSET_MS))}`;
}

function buildAllDayVEvent(params: {
  uid: string;
  dtstamp: string;
  now: Date;
  ymd: string;
  summary: string;
  description: string;
  alarmDaysBefore: number;
  todayYmd: string | null;
}): string[] {
  const startDate = params.ymd.replaceAll('-', '');
  const endDate = nextDayIcsDate(params.ymd);
  if (!endDate) return [];

  const escapedSummary = escapeRenewalIcsText(params.summary);
  const escapedDescription = escapeRenewalIcsText(params.description);

  const lines: string[] = [
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    `DTSTAMP:${params.dtstamp}`,
    `DTSTART;VALUE=DATE:${startDate}`,
    `DTEND;VALUE=DATE:${endDate}`,
    `SUMMARY:${escapedSummary}`,
    `DESCRIPTION:${escapedDescription}`,
    'STATUS:CONFIRMED',
  ];

  const triggerLine = resolveAlarmTriggerLine(params.ymd, params.alarmDaysBefore, params.todayYmd, params.now);
  if (triggerLine) {
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      triggerLine,
      `DESCRIPTION:${escapedSummary}`,
      'END:VALARM',
    );
  }

  lines.push('END:VEVENT');
  return lines;
}

/**
 * Counts how many RFC 5545 VEVENTs would be emitted for the given renewal items.
 */
export function countRenewalCalendarIcsEvents(
  items: readonly RenewalExportItem[] | null | undefined,
  options: RenewalExportFilterOptions & { todayYmd?: string | undefined } = {},
): number {
  const { items: exportable } = filterExportableRenewalItems(items, options);
  const minYmd = validYmd(options.todayYmd);
  let count = 0;
  for (const item of exportable) {
    const notice = resolveActionableNoticeDate(item);
    if (notice && (!minYmd || notice >= minYmd)) count += 1;
    const expiry = validYmd(item.expiryDate);
    if (expiry && (!minYmd || expiry >= minYmd)) count += 1;
  }
  return count;
}

/**
 * Builds an RFC 5545-compliant `.ics` calendar file with `VEVENT` entries for contract renewal
 * notice deadlines and expiry dates, each with a `VALARM` reminder (`-P7D` by default), CRLF
 * line endings, 75-octet UTF-8 line folding, and RFC 5545 text escaping.
 * Excludes confidential `hr_contract` and `meeting_minutes` envelopes by default.
 */
export function buildRenewalCalendarIcs(
  items: readonly RenewalExportItem[] | null | undefined,
  options: RenewalCalendarIcsOptions = {},
): string {
  const locale: RenewalExportLocale = options.locale === 'en' ? 'en' : 'vi';
  const { items: exportable } = filterExportableRenewalItems(items, options);
  const nowDate = options.now ?? new Date();
  const dtstamp = icsUtcStamp(nowDate);
  const minYmd = validYmd(options.todayYmd);
  const alarmDaysBefore =
    typeof options.alarmDaysBefore === 'number' &&
    Number.isInteger(options.alarmDaysBefore) &&
    options.alarmDaysBefore >= 0
      ? options.alarmDaysBefore
      : DEFAULT_ALARM_DAYS_BEFORE;

  const calName =
    locale === 'en'
      ? 'Ludy eSign - Contract Renewal Calendar'
      : 'Ludy eSign - Lịch gia hạn hợp đồng';

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//eSign Renewal Calendar Export//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeRenewalIcsText(calName)}`,
  ];

  for (const item of exportable) {
    const uidToken = sanitizeUidToken(item.envelopeId);
    const title = item.envelopeTitle.trim() || (locale === 'en' ? 'Contract' : 'Hợp đồng');
    const description = buildEventDescription(item, locale);
    const noticeDate = resolveActionableNoticeDate(item);
    const expiryDate = validYmd(item.expiryDate);

    if (noticeDate && (!minYmd || noticeDate >= minYmd)) {
      const noticeSummary =
        locale === 'en' ? `[Renewal Notice] ${title}` : `[Hạn báo gia hạn] ${title}`;
      lines.push(
        ...buildAllDayVEvent({
          uid: `ludy-sign-renewal-notice-${uidToken}@ludy`,
          dtstamp,
          now: nowDate,
          ymd: noticeDate,
          summary: noticeSummary,
          description,
          alarmDaysBefore,
          todayYmd: minYmd,
        }),
      );
    }

    if (expiryDate && (!minYmd || expiryDate >= minYmd)) {
      const expirySummary =
        locale === 'en' ? `[Contract Expiry] ${title}` : `[Hết hạn hợp đồng] ${title}`;
      lines.push(
        ...buildAllDayVEvent({
          uid: `ludy-sign-renewal-expiry-${uidToken}@ludy`,
          dtstamp,
          now: nowDate,
          ymd: expiryDate,
          summary: expirySummary,
          description,
          alarmDaysBefore,
          todayYmd: minYmd,
        }),
      );
    }
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldRenewalIcsLine).join('\r\n')}\r\n`;
}

export function renewalRegisterCsvFilename(todayYmd?: string): string {
  const safeDate = validYmd(todayYmd) ?? 'export';
  return `ludy-sign-renewal-register-${safeDate}.csv`;
}

export function renewalCalendarIcsFilename(todayYmd?: string): string {
  const safeDate = validYmd(todayYmd) ?? 'export';
  return `ludy-sign-renewals-${safeDate}.ics`;
}
