// SPDX-License-Identifier: AGPL-3.0-only
// Wave 46C (Slice 151, #12699): Pure deterministic helpers for Monthly & Quarterly
// Completed Contract Register Export: ICT month/quarter filtering, party extraction,
// Excel-safe UTF-8 BOM CSV with formula-injection neutralization, and clean 1-page
// printable audit binder sheet HTML with SHA-256 verification hashes.
import {
  getCurrentVietnamYear,
  getVietnamTodayYmd,
  sanitizeArchiveCsvCell,
} from '../../lib/sign-archive-organizer.ts';
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import { formatIctDateTime } from '../../lib/sign-business-hours.ts';
import { escapeBulkRosterHtml } from '../../lib/sign-bulk-roster.ts';

export type MonthlyRegisterLocale = 'vi' | 'en';
export type MonthlyRegisterPeriodMode = 'month' | 'quarter';
export type MonthlyRegisterHashStatus = 'verified' | 'unverified' | 'pending' | 'error';

export interface MonthlyRegisterPeriod {
  readonly mode: MonthlyRegisterPeriodMode;
  readonly year: number;
  /** 1..12 when mode === 'month'. */
  readonly month: number;
  /** 1..4 when mode === 'quarter'. */
  readonly quarter: 1 | 2 | 3 | 4;
}

export interface MonthlyRegisterPeriodRange {
  readonly key: string;
  readonly label: string;
  readonly dateFrom: string;
  readonly dateTo: string;
}

export interface MonthlyRegisterHashInfo {
  readonly sha256: string | null;
  readonly hashKind: 'sealed' | 'source' | 'none';
  readonly verified: boolean;
  readonly status: MonthlyRegisterHashStatus;
}

export interface MonthlyRegisterRow {
  readonly envelopeId: string;
  readonly envelope: SignEnvelopeSummary;
  readonly title: string;
  readonly parties: string;
  readonly partyList: readonly string[];
  readonly completedAt: string | null;
  readonly completedYmd: string;
  readonly certificateCode: string | null;
  readonly folderLabel: string;
  readonly sha256: string | null;
  readonly hashKind: 'sealed' | 'source' | 'none';
  readonly hashStatus: MonthlyRegisterHashStatus;
}

const CSV_UTF8_BOM = '\uFEFF';

const ICT_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

interface IctYmdParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly ymd: string;
}

export function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, '0');
}

function getIctParts(date: Date): IctYmdParts | null {
  if (!Number.isFinite(date.getTime())) return null;
  const parts = ICT_DATE_PARTS_FORMATTER.formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  if (!y || !m || !d) return null;
  const year = Number.parseInt(y, 10);
  const month = Number.parseInt(m, 10);
  const day = Number.parseInt(d, 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return { year, month, day, ymd: `${y}-${m}-${d}` };
}

function parseIsoToIctParts(iso: string | null | undefined): IctYmdParts | null {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return getIctParts(new Date(ms));
}

function stripDiacriticsLower(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function getCurrentVietnamPeriod(
  mode: MonthlyRegisterPeriodMode = 'month',
  now: Date = new Date(),
): MonthlyRegisterPeriod {
  const validNow = Number.isFinite(now.getTime()) ? now : new Date();
  const parts = getIctParts(validNow);
  const year = parts?.year ?? validNow.getUTCFullYear();
  const month = parts?.month ?? validNow.getUTCMonth() + 1;
  const quarter = (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  return { mode, year, month, quarter };
}

export function shiftVietnamPeriod(
  period: MonthlyRegisterPeriod,
  offset: number,
): MonthlyRegisterPeriod {
  if (period.mode === 'month') {
    const totalMonths = period.year * 12 + (period.month - 1) + offset;
    const nextYear = Math.floor(totalMonths / 12);
    const nextMonth = (((totalMonths % 12) + 12) % 12) + 1;
    const nextQuarter = (Math.floor((nextMonth - 1) / 3) + 1) as 1 | 2 | 3 | 4;
    return { mode: 'month', year: nextYear, month: nextMonth, quarter: nextQuarter };
  }
  const totalQuarters = period.year * 4 + (period.quarter - 1) + offset;
  const nextYear = Math.floor(totalQuarters / 4);
  const nextQuarter = ((((totalQuarters % 4) + 4) % 4) + 1) as 1 | 2 | 3 | 4;
  const nextMonth = (nextQuarter - 1) * 3 + 1;
  return { mode: 'quarter', year: nextYear, month: nextMonth, quarter: nextQuarter };
}

export function describeMonthlyRegisterPeriod(
  period: MonthlyRegisterPeriod,
  locale: MonthlyRegisterLocale,
): MonthlyRegisterPeriodRange {
  const safeYear = Math.trunc(period.year);
  if (period.mode === 'month') {
    const safeMonth = Math.min(12, Math.max(1, Math.trunc(period.month)));
    const lastDay = new Date(Date.UTC(safeYear, safeMonth, 0)).getUTCDate();
    const key = `${safeYear}-${pad2(safeMonth)}`;
    const label = locale === 'en' ? `${safeYear}-${pad2(safeMonth)}` : `Tháng ${pad2(safeMonth)}/${safeYear}`;
    return {
      key,
      label,
      dateFrom: `${safeYear}-${pad2(safeMonth)}-01`,
      dateTo: `${safeYear}-${pad2(safeMonth)}-${pad2(lastDay)}`,
    };
  }
  const safeQuarter = Math.min(4, Math.max(1, Math.trunc(period.quarter))) as 1 | 2 | 3 | 4;
  const startMonth = (safeQuarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(safeYear, endMonth, 0)).getUTCDate();
  const key = `${safeYear}-Q${safeQuarter}`;
  const label = locale === 'en' ? `Q${safeQuarter} ${safeYear}` : `Quý ${safeQuarter}/${safeYear}`;
  return {
    key,
    label,
    dateFrom: `${safeYear}-${pad2(startMonth)}-01`,
    dateTo: `${safeYear}-${pad2(endMonth)}-${pad2(lastDay)}`,
  };
}

export function collectCompletedRegisterYears(
  envelopes: readonly SignEnvelopeSummary[],
  now: Date = new Date(),
): number[] {
  const years = new Set<number>([getCurrentVietnamYear(now)]);
  for (const env of envelopes) {
    if (env.status !== 'completed') continue;
    const parts = parseIsoToIctParts(env.completedAt ?? env.updatedAt);
    if (parts) years.add(parts.year);
  }
  return [...years].sort((a, b) => b - a);
}

export function extractEnvelopeParties(
  envelope: Pick<SignEnvelopeSummary, 'recipients' | 'signerSummary'>,
  locale: MonthlyRegisterLocale,
): string[] {
  const recipients = envelope.recipients ?? [];
  const signers = recipients.filter((r) => r.signerRole === 'signer');
  const pool = signers.length > 0 ? signers : recipients;
  const seen = new Set<string>();
  const names: string[] = [];
  for (const r of pool) {
    const clean = r.displayName?.trim();
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    names.push(clean);
  }
  if (names.length === 0 && envelope.signerSummary.total > 0) {
    names.push(
      locale === 'en'
        ? `${envelope.signerSummary.signed}/${envelope.signerSummary.total} signer(s)`
        : `${envelope.signerSummary.signed}/${envelope.signerSummary.total} bên ký`,
    );
  }
  return names;
}

function formatSourceLabel(
  envelope: Pick<SignEnvelopeSummary, 'folderName' | 'sourceKind'>,
  locale: MonthlyRegisterLocale,
): string {
  const folder = envelope.folderName?.trim();
  if (folder) return folder;
  if (locale === 'en') {
    if (envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order') return 'CRM';
    if (envelope.sourceKind === 'hr_contract') return 'HR';
    if (envelope.sourceKind === 'external_archived') return 'Archived paper';
    return 'Standalone';
  }
  if (envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order') return 'CRM';
  if (envelope.sourceKind === 'hr_contract') return 'Nhân sự';
  if (envelope.sourceKind === 'external_archived') return 'Hợp đồng giấy';
  return 'Ký trực tiếp';
}

export function buildMonthlyRegisterRows(
  envelopes: readonly SignEnvelopeSummary[],
  period: MonthlyRegisterPeriod,
  locale: MonthlyRegisterLocale,
  hashMap: Readonly<Record<string, MonthlyRegisterHashInfo>> = {},
  search = '',
): MonthlyRegisterRow[] {
  const range = describeMonthlyRegisterPeriod(period, locale);
  const normQuery = stripDiacriticsLower(search);
  const rows: MonthlyRegisterRow[] = [];

  for (const env of envelopes) {
    if (env.status !== 'completed') continue;
    const completionIso = env.completedAt ?? env.updatedAt;
    const parts = parseIsoToIctParts(completionIso);
    if (!parts) continue;
    if (parts.ymd < range.dateFrom || parts.ymd > range.dateTo) continue;

    const partyList = extractEnvelopeParties(env, locale);
    const parties = partyList.join('; ');
    const hashInfo = hashMap[env.id];
    const sha256 = hashInfo?.sha256 ?? null;
    const hashKind = hashInfo?.hashKind ?? 'none';
    const hashStatus: MonthlyRegisterHashStatus = hashInfo ? hashInfo.status : 'pending';
    const folderLabel = formatSourceLabel(env, locale);

    if (normQuery) {
      const hay = stripDiacriticsLower(
        `${env.title} ${parties} ${env.certificateCode ?? ''} ${sha256 ?? ''} ${folderLabel}`,
      );
      if (!hay.includes(normQuery)) continue;
    }

    rows.push({
      envelopeId: env.id,
      envelope: env,
      title: env.title,
      parties,
      partyList,
      completedAt: completionIso,
      completedYmd: parts.ymd,
      certificateCode: env.certificateCode,
      folderLabel,
      sha256,
      hashKind,
      hashStatus,
    });
  }

  rows.sort((a, b) => {
    const aMs = a.completedAt ? Date.parse(a.completedAt) : 0;
    const bMs = b.completedAt ? Date.parse(b.completedAt) : 0;
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) {
      return bMs - aMs;
    }
    return a.title.localeCompare(b.title, locale === 'en' ? 'en' : 'vi');
  });

  return rows;
}

export function sanitizeMonthlyRegisterCsvCell(raw: string): string {
  return sanitizeArchiveCsvCell(raw);
}

export function formatMonthlyRegisterHashStatus(
  status: MonthlyRegisterHashStatus,
  locale: MonthlyRegisterLocale,
): string {
  if (locale === 'en') {
    if (status === 'verified') return 'Verified';
    if (status === 'unverified') return 'Unverified';
    if (status === 'error') return 'Check failed';
    return 'Not checked';
  }
  if (status === 'verified') return 'Đã xác thực';
  if (status === 'unverified') return 'Chưa xác thực';
  if (status === 'error') return 'Lỗi kiểm tra';
  return 'Chưa kiểm tra';
}

function formatCompletedDisplay(iso: string | null, locale: MonthlyRegisterLocale): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return formatIctDateTime(ms, locale);
}

export function monthlyRegisterCsvFilename(periodKey: string, todayYmd?: string): string {
  const safePeriod = periodKey.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24) || 'period';
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-contract-register-${safePeriod}-${datePart}.csv`;
}

export function monthlyRegisterPrintFilename(periodKey: string, todayYmd?: string): string {
  const safePeriod = periodKey.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24) || 'period';
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-contract-register-${safePeriod}-${datePart}.html`;
}

export function buildMonthlyRegisterCsv(
  rows: readonly MonthlyRegisterRow[],
  locale: MonthlyRegisterLocale,
): string {
  const isEn = locale === 'en';
  const headers = isEn
    ? [
        '#',
        'Document title',
        'Parties',
        'Completion date (ICT)',
        'Certificate code',
        'SHA-256 verification hash',
        'Verification status',
        'Folder / Source',
      ]
    : [
        'STT',
        'Tên hợp đồng / tài liệu',
        'Các bên ký',
        'Ngày hoàn tất (giờ VN)',
        'Mã chứng thư',
        'Mã băm xác thực SHA-256',
        'Trạng thái xác thực',
        'Thư mục / Nguồn',
      ];

  const lines: string[] = [headers.map(sanitizeMonthlyRegisterCsvCell).join(',')];

  rows.forEach((row, idx) => {
    const cells = [
      String(idx + 1),
      row.title,
      row.parties,
      formatCompletedDisplay(row.completedAt, locale),
      row.certificateCode ?? '',
      row.sha256 ?? '',
      formatMonthlyRegisterHashStatus(row.hashStatus, locale),
      row.folderLabel,
    ];
    lines.push(cells.map(sanitizeMonthlyRegisterCsvCell).join(','));
  });

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function buildMonthlyRegisterPrintHtml(input: {
  readonly periodRange: MonthlyRegisterPeriodRange;
  readonly rows: readonly MonthlyRegisterRow[];
  readonly orgName?: string | null | undefined;
  readonly generatedAtLabel: string;
  readonly locale: MonthlyRegisterLocale;
  readonly vySummaryText?: string | null | undefined;
}): string {
  const isEn = input.locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const verifiedCount = input.rows.filter((r) => r.hashStatus === 'verified' && Boolean(r.sha256)).length;
  const partySet = new Set<string>();
  for (const row of input.rows) {
    for (const p of row.partyList) partySet.add(p.toLowerCase());
  }

  const heading = isEn
    ? 'Completed Contract Register (Audit Binder Sheet)'
    : 'Sổ đăng ký hợp đồng đã hoàn tất (Bản lưu kiểm toán)';

  const labels = isEn
    ? {
        org: 'Organization',
        period: 'Reporting period',
        dateRange: 'Date range (ICT)',
        generatedAt: 'Generated',
        totalContracts: 'Completed contracts',
        verifiedHashes: 'Verified SHA-256 hashes',
        uniqueParties: 'Unique parties',
        colIdx: '#',
        colTitle: 'Document title',
        colParties: 'Parties',
        colCompleted: 'Completed (ICT)',
        colCert: 'Certificate',
        colHash: 'SHA-256 verification hash',
        colStatus: 'Verification',
        empty: 'No completed contracts found in this period.',
        vyHeading: 'Vy monthly register summary note (AI-generated, human review required)',
        sigAccountant: 'Prepared by (Accountant)',
        sigDirector: 'Approved by (Director / Owner)',
        sigHint: '(Sign and print full name)',
      }
    : {
        org: 'Doanh nghiệp',
        period: 'Kỳ báo cáo',
        dateRange: 'Khoảng ngày (giờ VN)',
        generatedAt: 'Xuất lúc',
        totalContracts: 'Hợp đồng hoàn tất',
        verifiedHashes: 'Mã SHA-256 đã xác thực',
        uniqueParties: 'Số bên tham gia ký',
        colIdx: 'STT',
        colTitle: 'Tên hợp đồng / tài liệu',
        colParties: 'Các bên ký',
        colCompleted: 'Ngày hoàn tất (giờ VN)',
        colCert: 'Mã chứng thư',
        colHash: 'Mã băm xác thực SHA-256',
        colStatus: 'Xác thực',
        empty: 'Không có hợp đồng hoàn tất nào trong kỳ đã chọn.',
        vyHeading: 'Ghi chú tóm tắt kỳ từ Vy (AI hỗ trợ, cần người kiểm tra trước khi lưu)',
        sigAccountant: 'Người lập sổ (Kế toán)',
        sigDirector: 'Giám đốc duyệt',
        sigHint: '(Ký và ghi rõ họ tên)',
      };

  const rowsHtml =
    input.rows.length === 0
      ? `<tr><td colspan="7" class="empty">${escapeBulkRosterHtml(labels.empty)}</td></tr>`
      : input.rows
          .map((row, idx) => {
            const completedText = formatCompletedDisplay(row.completedAt, input.locale) || '-';
            const certText = row.certificateCode ?? '-';
            const hashText = row.sha256 ?? '-';
            const statusText = formatMonthlyRegisterHashStatus(row.hashStatus, input.locale);
            return `<tr>
  <td class="num">${escapeBulkRosterHtml(String(idx + 1))}</td>
  <td><strong>${escapeBulkRosterHtml(row.title)}</strong></td>
  <td>${escapeBulkRosterHtml(row.parties || '-')}</td>
  <td class="num">${escapeBulkRosterHtml(completedText)}</td>
  <td class="mono">${escapeBulkRosterHtml(certText)}</td>
  <td class="mono hash">${escapeBulkRosterHtml(hashText)}</td>
  <td>${escapeBulkRosterHtml(statusText)}</td>
</tr>`;
          })
          .join('\n');

  const cleanVy = input.vySummaryText?.trim() ?? '';
  const vySectionHtml = cleanVy
    ? `<section class="vy-box">
  <h2>${escapeBulkRosterHtml(labels.vyHeading)}</h2>
  <p>${escapeBulkRosterHtml(cleanVy)}</p>
</section>`
    : '';

  const orgLineHtml = input.orgName?.trim()
    ? `<div class="sub">${escapeBulkRosterHtml(labels.org)}: ${escapeBulkRosterHtml(input.orgName.trim())}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeBulkRosterHtml(`${heading} - ${input.periodRange.label}`)}</title>
<style>
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 14px; font-size: 11px; line-height: 1.38; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; border-bottom: 2px solid currentColor; padding-bottom: 8px; margin-bottom: 10px; }
h1 { margin: 0 0 3px; font-size: 15px; font-weight: 700; }
.sub { font-size: 11px; opacity: 0.85; }
.meta { text-align: right; font-size: 10.5px; opacity: 0.85; }
h2 { font-size: 11.5px; font-weight: 700; margin: 0 0 4px; }
.kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 6px 8px; }
.kpi-label { font-size: 10px; opacity: 0.72; }
.kpi-value { font-size: 13.5px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 4px 6px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 10.5px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.5px; }
.hash { word-break: break-all; max-width: 220px; }
td.empty { text-align: center; opacity: 0.7; padding: 12px; }
.vy-box { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 7px 9px; margin-top: 10px; }
.vy-box p { margin: 0; white-space: pre-wrap; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; margin-top: 18px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 11px; }
.sig-hint { font-size: 10px; opacity: 0.72; margin-top: 2px; margin-bottom: 38px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <h1>${escapeBulkRosterHtml(heading)}</h1>
    <div class="sub"><strong>${escapeBulkRosterHtml(labels.period)}: ${escapeBulkRosterHtml(input.periodRange.label)}</strong></div>
    ${orgLineHtml}
  </div>
  <div class="meta">
    <div>${escapeBulkRosterHtml(labels.dateRange)}: ${escapeBulkRosterHtml(input.periodRange.dateFrom)} .. ${escapeBulkRosterHtml(input.periodRange.dateTo)}</div>
    <div>${escapeBulkRosterHtml(labels.generatedAt)}: ${escapeBulkRosterHtml(input.generatedAtLabel)}</div>
  </div>
</div>

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.totalContracts)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.rows.length))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.verifiedHashes)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(verifiedCount))}/${escapeBulkRosterHtml(String(input.rows.length))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.uniqueParties)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(partySet.size))}</div></div>
</div>

<table>
<thead>
<tr>
  <th class="num">${escapeBulkRosterHtml(labels.colIdx)}</th>
  <th>${escapeBulkRosterHtml(labels.colTitle)}</th>
  <th>${escapeBulkRosterHtml(labels.colParties)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colCompleted)}</th>
  <th>${escapeBulkRosterHtml(labels.colCert)}</th>
  <th>${escapeBulkRosterHtml(labels.colHash)}</th>
  <th>${escapeBulkRosterHtml(labels.colStatus)}</th>
</tr>
</thead>
<tbody>
${rowsHtml}
</tbody>
</table>

${vySectionHtml}

<div class="signatures">
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigAccountant)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigDirector)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
</div>
</body>
</html>`;
}
