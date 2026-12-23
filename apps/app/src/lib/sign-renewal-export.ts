// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 39B / Slice 113 (#12007): browser Contract Renewal Register CSV (Excel) and
// RFC 5545 Calendar (.ics) export helpers for @ludy/app. Self-contained so @ludy/app stays
// decoupled from the Node-coupled root @ludy/sign package (zero deep imports, zero protected
// package.json changes), while keeping identical deterministic formatting rules to
// packages/sign/src/renewal-export.ts.
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';

export const RENEWAL_EXPORT_UTF8_BOM = '\uFEFF';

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

export interface RenewalExportDownloadResult {
  ok: boolean;
  exportedCount: number;
  excludedConfidentialCount: number;
}

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const MAX_ICS_LINE_OCTETS = 75;
const DEFAULT_ALARM_DAYS_BEFORE = 7;
const MS_PER_DAY = 86_400_000;
const UTF8 = new TextEncoder();

function isConfidentialSourceKind(sourceKind: string | null | undefined): boolean {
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

function formatDecimalString(raw: string | null | undefined, currency: string | null | undefined): string {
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

function sanitizeCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/[\u2028\u2029]/g, ' ')
    .replace(/\p{Cc}/gu, (c) => (c === '\t' ? c : ''));
}

function foldIcsLine(line: string): string {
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

function diffYmdDays(targetYmd: string, anchorYmd: string): number | null {
  const target = parseValidYmd(targetYmd);
  const anchor = parseValidYmd(anchorYmd);
  if (!target || !anchor) return null;
  const targetMs = Date.UTC(target.y, target.m - 1, target.d);
  const anchorMs = Date.UTC(anchor.y, anchor.m - 1, anchor.d);
  return Math.round((targetMs - anchorMs) / MS_PER_DAY);
}

const ALARM_URGENT_OFFSET_MS = 15 * 60_000;

function resolveAlarmTriggerLine(ymd: string, todayYmd: string | null, now: Date): string {
  if (!todayYmd) return `TRIGGER:-P${String(DEFAULT_ALARM_DAYS_BEFORE)}D`;
  const daysUntil = diffYmdDays(ymd, todayYmd);
  if (daysUntil === null || daysUntil > DEFAULT_ALARM_DAYS_BEFORE) {
    return `TRIGGER:-P${String(DEFAULT_ALARM_DAYS_BEFORE)}D`;
  }
  const baseMs = Number.isNaN(now.getTime()) ? 0 : now.getTime();
  return `TRIGGER;VALUE=DATE-TIME:${icsUtcStamp(new Date(baseMs + ALARM_URGENT_OFFSET_MS))}`;
}

function filterItems(
  items: readonly RenewalExportItem[],
  todayYmd?: string | undefined,
): {
  items: RenewalExportItem[];
  excludedConfidentialCount: number;
  icsEventCount: number;
} {
  const seen = new Set<string>();
  const filtered: RenewalExportItem[] = [];
  const minYmd = validYmd(todayYmd);
  let excludedConfidentialCount = 0;
  let icsEventCount = 0;

  for (const item of items) {
    const id = item.envelopeId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    if (isConfidentialSourceKind(item.sourceKind)) {
      excludedConfidentialCount += 1;
      continue;
    }
    if (isInactiveRenewal(item)) continue;
    filtered.push(item);
    const notice = resolveActionableNoticeDate(item);
    if (notice && (!minYmd || notice >= minYmd)) icsEventCount += 1;
    const expiry = validYmd(item.expiryDate);
    if (expiry && (!minYmd || expiry >= minYmd)) icsEventCount += 1;
  }

  filtered.sort((a, b) => {
    const dateA = resolveActionableNoticeDate(a) ?? validYmd(a.expiryDate) ?? '9999-12-31';
    const dateB = resolveActionableNoticeDate(b) ?? validYmd(b.expiryDate) ?? '9999-12-31';
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const byTitle = a.envelopeTitle.trim().localeCompare(b.envelopeTitle.trim());
    if (byTitle !== 0) return byTitle;
    return a.envelopeId.localeCompare(b.envelopeId);
  });

  return { items: filtered, excludedConfidentialCount, icsEventCount };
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

function buildCsvFromFiltered(exportable: readonly RenewalExportItem[], locale: RenewalExportLocale): string {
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

  const lines: string[] = [headers.map(sanitizeCsvCell).join(',')];

  for (const item of exportable) {
    const currency = normalizeCurrency(item.currency);
    const noticeDate = resolveActionableNoticeDate(item) ?? '';
    const noticeDays =
      typeof item.renewalNoticeDays === 'number' && Number.isFinite(item.renewalNoticeDays) && item.renewalNoticeDays > 0
        ? String(Math.trunc(item.renewalNoticeDays))
        : '';
    const autoRenewText =
      locale === 'en' ? (item.autoRenew ? 'Yes' : 'No') : item.autoRenew ? 'Có' : 'Không';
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
      formatDecimalString(item.contractValue, currency),
      currency,
      statusLabel(item.obligationStatus ?? item.envelopeStatus, locale),
      pendingCount,
      overdueCount,
      validYmd(item.nextObligationDueDate) ?? '',
    ];
    lines.push(row.map(sanitizeCsvCell).join(','));
  }

  return `${RENEWAL_EXPORT_UTF8_BOM}${lines.join('\r\n')}`;
}

function buildEventDescription(item: RenewalExportItem, locale: RenewalExportLocale): string {
  const lines: string[] = [];
  const counterparty = item.counterpartyName?.trim() ?? '';
  const currency = normalizeCurrency(item.currency);
  const value = formatDecimalString(item.contractValue, currency);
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

function buildAllDayVEvent(params: {
  uid: string;
  dtstamp: string;
  now: Date;
  ymd: string;
  summary: string;
  description: string;
  todayYmd: string | null;
}): string[] {
  const startDate = params.ymd.replaceAll('-', '');
  const endDate = nextDayIcsDate(params.ymd);
  if (!endDate) return [];

  const escapedSummary = escapeIcsText(params.summary);
  const escapedDescription = escapeIcsText(params.description);
  const triggerLine = resolveAlarmTriggerLine(params.ymd, params.todayYmd, params.now);

  return [
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    `DTSTAMP:${params.dtstamp}`,
    `DTSTART;VALUE=DATE:${startDate}`,
    `DTEND;VALUE=DATE:${endDate}`,
    `SUMMARY:${escapedSummary}`,
    `DESCRIPTION:${escapedDescription}`,
    'STATUS:CONFIRMED',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    triggerLine,
    `DESCRIPTION:${escapedSummary}`,
    'END:VALARM',
    'END:VEVENT',
  ];
}

function buildIcsFromFiltered(
  exportable: readonly RenewalExportItem[],
  locale: RenewalExportLocale,
  options?: { todayYmd?: string | undefined; now?: Date | undefined },
): string {
  const nowDate = options?.now ?? new Date();
  const dtstamp = icsUtcStamp(nowDate);
  const minYmd = validYmd(options?.todayYmd);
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
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
  ];

  for (const item of exportable) {
    const uidToken = sanitizeUidToken(item.envelopeId);
    const title = item.envelopeTitle.trim() || (locale === 'en' ? 'Contract' : 'Hợp đồng');
    const description = buildEventDescription(item, locale);
    const noticeDate = resolveActionableNoticeDate(item);
    const expiryDate = validYmd(item.expiryDate);

    if (noticeDate && (!minYmd || noticeDate >= minYmd)) {
      lines.push(
        ...buildAllDayVEvent({
          uid: `ludy-sign-renewal-notice-${uidToken}@ludy`,
          dtstamp,
          now: nowDate,
          ymd: noticeDate,
          summary: locale === 'en' ? `[Renewal Notice] ${title}` : `[Hạn báo gia hạn] ${title}`,
          description,
          todayYmd: minYmd,
        }),
      );
    }

    if (expiryDate && (!minYmd || expiryDate >= minYmd)) {
      lines.push(
        ...buildAllDayVEvent({
          uid: `ludy-sign-renewal-expiry-${uidToken}@ludy`,
          dtstamp,
          now: nowDate,
          ymd: expiryDate,
          summary: locale === 'en' ? `[Contract Expiry] ${title}` : `[Hết hạn hợp đồng] ${title}`,
          description,
          todayYmd: minYmd,
        }),
      );
    }
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

export function buildAppRenewalRegisterCsv(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale },
): string {
  const filtered = filterItems(toRenewalExportItems(renewals));
  return buildCsvFromFiltered(filtered.items, options.locale);
}

export function buildAppRenewalCalendarIcs(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale; todayYmd?: string | undefined; now?: Date | undefined },
): string {
  const filtered = filterItems(toRenewalExportItems(renewals), options.todayYmd);
  return buildIcsFromFiltered(filtered.items, options.locale, {
    todayYmd: options.todayYmd,
    now: options.now,
  });
}

export function toRenewalExportItems(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
): RenewalExportItem[] {
  return (renewals ?? []).map((item) => ({
    envelopeId: item.envelope.id,
    envelopeTitle: item.envelope.title,
    envelopeStatus: item.envelope.status,
    sourceKind: item.envelope.sourceKind,
    obligationStatus: item.obligation.status,
    supersededByEnvelopeId: item.obligation.supersededByEnvelopeId,
    counterpartyName: item.obligation.counterpartyName,
    effectiveDate: item.obligation.effectiveDate,
    expiryDate: item.obligation.expiryDate,
    renewalNoticeDate: item.renewalNoticeDate,
    renewalNoticeDays: item.obligation.renewalNoticeDays,
    autoRenew: item.obligation.autoRenew,
    contractValue: item.obligation.contractValue,
    currency: item.obligation.currency,
    pendingObligationCount: item.pendingObligationCount,
    overdueObligationCount: item.overdueObligationCount,
    nextObligationDueDate: item.nextObligationDueDate,
  }));
}

export function summarizeRenewalExportScope(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  todayYmd?: string | undefined,
): {
  exportableCount: number;
  icsEventCount: number;
  excludedConfidentialCount: number;
} {
  const filtered = filterItems(toRenewalExportItems(renewals), todayYmd);
  return {
    exportableCount: filtered.items.length,
    icsEventCount: filtered.icsEventCount,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}

function triggerBrowserFileDownload(filename: string, content: string, mimeType: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } else {
      URL.revokeObjectURL(objectUrl);
    }
  }
  return true;
}

export function downloadRenewalRegisterCsv(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale; todayYmd?: string | undefined },
): RenewalExportDownloadResult {
  const filtered = filterItems(toRenewalExportItems(renewals));
  if (filtered.items.length === 0) {
    return {
      ok: false,
      exportedCount: 0,
      excludedConfidentialCount: filtered.excludedConfidentialCount,
    };
  }
  const csv = buildCsvFromFiltered(filtered.items, options.locale);
  const safeDate = validYmd(options.todayYmd) ?? 'export';
  const filename = `ludy-sign-renewal-register-${safeDate}.csv`;
  const ok = triggerBrowserFileDownload(filename, csv, 'text/csv;charset=utf-8');
  return {
    ok,
    exportedCount: filtered.items.length,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}

export function downloadRenewalCalendarIcs(
  renewals: readonly SignObligationRenewalListItem[] | null | undefined,
  options: { locale: RenewalExportLocale; todayYmd?: string | undefined; now?: Date | undefined },
): RenewalExportDownloadResult {
  const filtered = filterItems(toRenewalExportItems(renewals), options.todayYmd);
  if (filtered.icsEventCount === 0) {
    return {
      ok: false,
      exportedCount: 0,
      excludedConfidentialCount: filtered.excludedConfidentialCount,
    };
  }
  const ics = buildIcsFromFiltered(filtered.items, options.locale, {
    todayYmd: options.todayYmd,
    now: options.now,
  });
  const safeDate = validYmd(options.todayYmd) ?? 'export';
  const filename = `ludy-sign-renewals-${safeDate}.ics`;
  const ok = triggerBrowserFileDownload(filename, ics, 'text/calendar;charset=utf-8');
  return {
    ok,
    exportedCount: filtered.icsEventCount,
    excludedConfidentialCount: filtered.excludedConfidentialCount,
  };
}
