// SPDX-License-Identifier: AGPL-3.0-only
// Wave 44B (Slice 140, #12561): Pure deterministic helpers for All-Staff Policy Acknowledgement Tracker:
// batch grouping over sign.envelope.list data, Pending/Signed/Declined filtering, Vietnamese/English
// Zalo/SMS reminder text, formula-safe UTF-8 BOM CSV export, and 1-page printable HR sign-off HTML.
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import {
  getVietnamTodayYmd,
  sanitizeArchiveCsvCell,
} from '../../lib/sign-archive-organizer.ts';
import { formatIctDateTime } from '../../lib/sign-business-hours.ts';
import { escapeBulkRosterHtml } from '../../lib/sign-bulk-roster.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';

export type PolicyAckStatus = 'pending' | 'signed' | 'declined';
export type PolicyAckFilter = 'all' | PolicyAckStatus;
export type PolicyAckLocale = 'vi' | 'en';

export interface PolicyAckStaffRow {
  readonly envelopeId: string;
  readonly envelope: SignEnvelopeSummary;
  readonly staffName: string;
  readonly status: PolicyAckStatus;
  readonly rawStatus: SignEnvelopeStatus;
  readonly viewedAt: string | null;
  readonly sentAt: string | null;
  readonly signedAt: string | null;
  readonly expiresAt: string | null;
  readonly certificateCode: string | null;
}

export interface PolicyAckBatchGroup {
  readonly key: string;
  readonly title: string;
  readonly rows: readonly PolicyAckStaffRow[];
  readonly total: number;
  readonly signedCount: number;
  readonly pendingCount: number;
  readonly declinedCount: number;
  readonly completionPct: number;
  readonly latestSentAt: string | null;
  readonly latestSignedAt: string | null;
}

export interface PolicyZaloReminderResult {
  readonly text: string;
  readonly pendingCount: number;
  readonly listedCount: number;
  readonly overflowCount: number;
}

const CSV_UTF8_BOM = '\uFEFF';
const DEFAULT_MAX_REMINDER_NAMES = 20;

const POLICY_KEYWORD_PATTERNS: readonly RegExp[] = [
  /\bnoi quy\b/,
  /\bquy dinh\b/,
  /\bquy che\b/,
  /\bchinh sach\b/,
  /\bso tay\b/,
  /\bcam ket\b/,
  /\bbao mat\b/,
  /\bpolicy\b/,
  /\bhandbook\b/,
  /\backnowledgement\b/,
  /\backnowledgment\b/,
  /\bcode of conduct\b/,
  /\bnda\b/,
];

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

export function normalizePolicyTitle(title: string): string {
  return stripDiacriticsLower(title);
}

export function isPolicyKeywordTitle(title: string): boolean {
  const norm = normalizePolicyTitle(title);
  if (!norm) return false;
  return POLICY_KEYWORD_PATTERNS.some((re) => re.test(norm));
}

function resolvePrimarySigner(
  envelope: Pick<SignEnvelopeSummary, 'recipients'>,
) {
  const recipients = envelope.recipients ?? [];
  return recipients.find((r) => r.signerRole === 'signer') ?? recipients[0];
}

export function classifyPolicyAckStatus(
  envelope: Pick<SignEnvelopeSummary, 'status' | 'recipients'>,
): PolicyAckStatus {
  const recipients = envelope.recipients ?? [];
  const primary = resolvePrimarySigner(envelope);
  const signerCount = recipients.filter((r) => r.signerRole === 'signer').length;
  if (envelope.status === 'completed' || (signerCount <= 1 && recipients.length <= 1 && primary?.status === 'signed')) {
    return 'signed';
  }
  if (
    envelope.status === 'declined' ||
    envelope.status === 'expired' ||
    primary?.status === 'declined' ||
    primary?.status === 'expired'
  ) {
    return 'declined';
  }
  return 'pending';
}

function resolveStaffName(
  envelope: Pick<SignEnvelopeSummary, 'recipients' | 'id'>,
  locale: PolicyAckLocale,
): string {
  const displayName = resolvePrimarySigner(envelope)?.displayName?.trim();
  if (displayName) return displayName;
  const fallbackPrefix = locale === 'en' ? 'Staff member' : 'Nhân sự';
  return `${fallbackPrefix} #${envelope.id.slice(-6)}`;
}

function isoMax(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

const STATUS_SORT_ORDER: Record<PolicyAckStatus, number> = {
  pending: 0,
  declined: 1,
  signed: 2,
};

/**
 * Groups envelopes sent via All-Staff Policy Batch (`sourceKind === 'standalone'`, non-draft, non-voided)
 * by normalized title. Includes every multi-envelope batch (>= 2 staff) and any single-envelope
 * policy/handbook document so 1-person OPCs also see their policy acknowledgement status.
 */
export function groupPolicyAckBatches(
  envelopes: readonly SignEnvelopeSummary[],
  locale: PolicyAckLocale = 'vi',
): PolicyAckBatchGroup[] {
  const buckets = new Map<string, { title: string; envelopes: SignEnvelopeSummary[] }>();

  for (const envelope of envelopes) {
    if (envelope.sourceKind !== 'standalone') continue;
    if (envelope.status === 'draft' || envelope.status === 'voided') continue;
    const key = normalizePolicyTitle(envelope.title);
    if (!key) continue;
    const existing = buckets.get(key);
    if (existing) {
      existing.envelopes.push(envelope);
    } else {
      buckets.set(key, { title: envelope.title.trim() || envelope.title, envelopes: [envelope] });
    }
  }

  const groups: PolicyAckBatchGroup[] = [];

  for (const [key, bucket] of buckets) {
    if (bucket.envelopes.length < 2 && !isPolicyKeywordTitle(bucket.title)) {
      continue;
    }

    const rows: PolicyAckStaffRow[] = bucket.envelopes.map((envelope) => {
      const primary = resolvePrimarySigner(envelope);
      const status = classifyPolicyAckStatus(envelope);
      return {
        envelopeId: envelope.id,
        envelope,
        staffName: resolveStaffName(envelope, locale),
        status,
        rawStatus: envelope.status,
        viewedAt: primary?.viewedAt ?? null,
        sentAt: envelope.sentAt ?? envelope.createdAt,
        signedAt: envelope.completedAt ?? primary?.signedAt ?? null,
        expiresAt: envelope.expiresAt,
        certificateCode: envelope.certificateCode,
      };
    });

    rows.sort((a, b) => {
      const orderDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
      if (orderDiff !== 0) return orderDiff;
      return a.staffName.localeCompare(b.staffName, locale === 'en' ? 'en' : 'vi');
    });

    let signedCount = 0;
    let pendingCount = 0;
    let declinedCount = 0;
    let latestSentAt: string | null = null;
    let latestSignedAt: string | null = null;

    for (const row of rows) {
      if (row.status === 'signed') signedCount += 1;
      else if (row.status === 'pending') pendingCount += 1;
      else declinedCount += 1;
      latestSentAt = isoMax(latestSentAt, row.sentAt);
      latestSignedAt = isoMax(latestSignedAt, row.signedAt);
    }

    const total = rows.length;
    const completionPct = total > 0 ? Math.round((signedCount / total) * 100) : 0;

    groups.push({
      key,
      title: bucket.title,
      rows,
      total,
      signedCount,
      pendingCount,
      declinedCount,
      completionPct,
      latestSentAt,
      latestSignedAt,
    });
  }

  groups.sort((a, b) => {
    const aMs = a.latestSentAt ? Date.parse(a.latestSentAt) : 0;
    const bMs = b.latestSentAt ? Date.parse(b.latestSentAt) : 0;
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) {
      return bMs - aMs;
    }
    return b.total - a.total;
  });

  return groups;
}

export function filterPolicyAckRows(
  rows: readonly PolicyAckStaffRow[],
  filter: PolicyAckFilter,
  search = '',
): PolicyAckStaffRow[] {
  const normQuery = stripDiacriticsLower(search);
  return rows.filter((row) => {
    if (filter !== 'all' && row.status !== filter) return false;
    if (!normQuery) return true;
    const nameMatch = stripDiacriticsLower(row.staffName).includes(normQuery);
    const certMatch = row.certificateCode
      ? stripDiacriticsLower(row.certificateCode).includes(normQuery)
      : false;
    return nameMatch || certMatch;
  });
}

export function buildPolicyZaloReminder(
  batch: PolicyAckBatchGroup,
  locale: PolicyAckLocale,
  options?: { maxNames?: number | undefined; singleRow?: PolicyAckStaffRow | undefined },
): PolicyZaloReminderResult {
  const isEn = locale === 'en';
  if (options?.singleRow) {
    const row = options.singleRow;
    const text = isEn
      ? `Hi ${row.staffName}, please review and sign "${batch.title}" at your earliest convenience so HR can finalize the compliance record. Thank you!`
      : `Chào ${row.staffName}, nhờ bạn xem và ký xác nhận "${batch.title}" trong hôm nay để HR hoàn tất hồ sơ lưu nội bộ nhé. Cảm ơn bạn!`;
    return { text, pendingCount: 1, listedCount: 1, overflowCount: 0 };
  }

  const pendingRows = batch.rows.filter((row) => row.status === 'pending');
  if (pendingRows.length === 0) {
    return { text: '', pendingCount: 0, listedCount: 0, overflowCount: 0 };
  }

  const cap = Math.max(1, options?.maxNames ?? DEFAULT_MAX_REMINDER_NAMES);
  const listed = pendingRows.slice(0, cap);
  const overflowCount = Math.max(0, pendingRows.length - listed.length);
  const bulletLines = listed.map((row, idx) => `${idx + 1}. ${row.staffName}`);
  if (overflowCount > 0) {
    bulletLines.push(
      isEn ? `... and ${overflowCount} more staff member(s)` : `... và ${overflowCount} nhân sự khác`,
    );
  }

  const text = isEn
    ? [
        `[Policy Sign-Off Reminder] ${batch.title}`,
        `Progress: ${batch.signedCount}/${batch.total} signed (${batch.completionPct}%).`,
        `Pending staff (${pendingRows.length}):`,
        ...bulletLines,
        'Please open your signing link to acknowledge the document. Thank you!',
      ].join('\n')
    : [
        `[Nhắc ký xác nhận] ${batch.title}`,
        `Tiến độ hiện tại: ${batch.signedCount}/${batch.total} nhân sự đã ký (${batch.completionPct}%).`,
        `Danh sách còn chờ ký (${pendingRows.length}):`,
        ...bulletLines,
        'Nhờ mọi người mở link đã nhận để ký xác nhận sớm giúp HR hoàn tất hồ sơ nhé. Cảm ơn cả nhà!',
      ].join('\n');

  return {
    text,
    pendingCount: pendingRows.length,
    listedCount: listed.length,
    overflowCount,
  };
}

function formatStatusLabelForExport(
  row: Pick<PolicyAckStaffRow, 'status' | 'rawStatus'>,
  locale: PolicyAckLocale,
): string {
  if (locale === 'en') {
    if (row.status === 'signed') return 'Signed';
    if (row.rawStatus === 'expired') return 'Expired';
    if (row.status === 'declined') return 'Declined';
    return 'Pending';
  }
  if (row.status === 'signed') return 'Đã ký';
  if (row.rawStatus === 'expired') return 'Hết hạn';
  if (row.status === 'declined') return 'Từ chối';
  return 'Chờ ký';
}

function formatExportTimestamp(iso: string | null, locale: PolicyAckLocale): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return formatIctDateTime(ms, locale);
}

function slugifyFilenamePart(raw: string): string {
  const cleaned = stripDiacriticsLower(raw)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'policy-batch';
}

export function policyComplianceCsvFilename(batchTitle: string, todayYmd?: string): string {
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-policy-ack-${slugifyFilenamePart(batchTitle)}-${datePart}.csv`;
}

export function policyCompliancePrintFilename(batchTitle: string, todayYmd?: string): string {
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-policy-ack-${slugifyFilenamePart(batchTitle)}-${datePart}.html`;
}

export function buildPolicyComplianceCsv(
  batch: Pick<PolicyAckBatchGroup, 'title'>,
  rows: readonly PolicyAckStaffRow[],
  locale: PolicyAckLocale,
): string {
  const isEn = locale === 'en';
  const headers = isEn
    ? ['#', 'Policy / Document', 'Staff member', 'Status', 'Sent at (ICT)', 'Signed at (ICT)', 'Certificate code']
    : ['STT', 'Chính sách / Tài liệu', 'Nhân sự', 'Trạng thái', 'Đã gửi lúc (giờ VN)', 'Đã ký lúc (giờ VN)', 'Mã chứng thư'];

  const lines: string[] = [headers.map(sanitizeArchiveCsvCell).join(',')];

  rows.forEach((row, index) => {
    const cells = [
      String(index + 1),
      batch.title,
      row.staffName,
      formatStatusLabelForExport(row, locale),
      formatExportTimestamp(row.sentAt, locale),
      formatExportTimestamp(row.signedAt, locale),
      row.certificateCode ?? '',
    ];
    lines.push(cells.map(sanitizeArchiveCsvCell).join(','));
  });

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function buildPolicyCompliancePrintHtml(input: {
  batch: PolicyAckBatchGroup;
  rows: readonly PolicyAckStaffRow[];
  filterLabel: string;
  orgName?: string | null | undefined;
  generatedAtLabel: string;
  locale: PolicyAckLocale;
  vyNote?: string | null | undefined;
}): string {
  const isEn = input.locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const heading = isEn
    ? 'HR Policy Acknowledgement Compliance Summary'
    : 'Biên bản tổng hợp xác nhận chính sách nội bộ';
  const labels = isEn
    ? {
        org: 'Organization',
        generatedAt: 'Generated',
        filter: 'Filter',
        total: 'Total staff',
        signed: 'Signed',
        pending: 'Pending',
        declined: 'Declined / Expired',
        tableHeading: 'Staff acknowledgement log',
        colIdx: '#',
        colStaff: 'Staff member',
        colStatus: 'Status',
        colSent: 'Sent (ICT)',
        colSigned: 'Signed (ICT)',
        colCert: 'Certificate',
        empty: 'No staff records match the current filter.',
        vyHeading: 'Vy draft reminder note (human review required)',
        sigHr: 'Prepared by (HR / Admin)',
        sigOwner: 'Approved by (Director / Owner)',
        sigHint: '(Sign and print full name)',
      }
    : {
        org: 'Doanh nghiệp',
        generatedAt: 'Xuất lúc',
        filter: 'Bộ lọc',
        total: 'Tổng nhân sự',
        signed: 'Đã ký',
        pending: 'Chờ ký',
        declined: 'Từ chối / Hết hạn',
        tableHeading: 'Danh sách nhân sự xác nhận',
        colIdx: 'STT',
        colStaff: 'Nhân sự',
        colStatus: 'Trạng thái',
        colSent: 'Ngày gửi (giờ VN)',
        colSigned: 'Ngày ký (giờ VN)',
        colCert: 'Mã chứng thư',
        empty: 'Không có nhân sự nào khớp bộ lọc đang chọn.',
        vyHeading: 'Gợi ý lời nhắc ký từ Vy (cần người kiểm tra trước khi gửi)',
        sigHr: 'Người lập báo cáo (HR / Hành chính)',
        sigOwner: 'Giám đốc xác nhận',
        sigHint: '(Ký và ghi rõ họ tên)',
      };

  const rowsHtml =
    input.rows.length === 0
      ? `<tr><td colspan="6" class="empty">${escapeBulkRosterHtml(labels.empty)}</td></tr>`
      : input.rows
          .map((row, idx) => {
            const sentText = formatExportTimestamp(row.sentAt, input.locale) || '-';
            const signedText = formatExportTimestamp(row.signedAt, input.locale) || '-';
            const certText = row.certificateCode ?? '-';
            return `<tr>
  <td class="num">${escapeBulkRosterHtml(String(idx + 1))}</td>
  <td><strong>${escapeBulkRosterHtml(row.staffName)}</strong></td>
  <td>${escapeBulkRosterHtml(formatStatusLabelForExport(row, input.locale))}</td>
  <td class="num">${escapeBulkRosterHtml(sentText)}</td>
  <td class="num">${escapeBulkRosterHtml(signedText)}</td>
  <td class="mono">${escapeBulkRosterHtml(certText)}</td>
</tr>`;
          })
          .join('\n');

  const cleanVyNote = input.vyNote?.trim() ?? '';
  const vySectionHtml = cleanVyNote
    ? `<section class="vy-box">
  <h2>${escapeBulkRosterHtml(labels.vyHeading)}</h2>
  <pre>${escapeBulkRosterHtml(cleanVyNote)}</pre>
</section>`
    : '';

  const orgLineHtml = input.orgName?.trim()
    ? `<div class="sub">${escapeBulkRosterHtml(labels.org)}: ${escapeBulkRosterHtml(input.orgName.trim())}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeBulkRosterHtml(`${heading} - ${input.batch.title}`)}</title>
<style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 18px; font-size: 11.5px; line-height: 1.4; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; border-bottom: 2px solid currentColor; padding-bottom: 10px; margin-bottom: 12px; }
h1 { margin: 0 0 4px; font-size: 16px; font-weight: 700; }
.sub { font-size: 11.5px; opacity: 0.82; }
.meta { text-align: right; font-size: 11px; opacity: 0.85; }
h2 { font-size: 12.5px; font-weight: 700; margin: 14px 0 6px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 7px 9px; }
.kpi-label { font-size: 10.5px; opacity: 0.72; }
.kpi-value { font-size: 14px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 5px 7px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 11px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px; }
td.empty { text-align: center; opacity: 0.7; padding: 12px; }
.vy-box { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 8px 10px; margin-top: 12px; }
.vy-box pre { margin: 4px 0 0; white-space: pre-wrap; font-family: inherit; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; margin-top: 24px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 11.5px; }
.sig-hint { font-size: 10.5px; opacity: 0.72; margin-top: 2px; margin-bottom: 44px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <h1>${escapeBulkRosterHtml(heading)}</h1>
    <div class="sub"><strong>${escapeBulkRosterHtml(input.batch.title)}</strong></div>
    ${orgLineHtml}
  </div>
  <div class="meta">
    <div>${escapeBulkRosterHtml(labels.generatedAt)}: ${escapeBulkRosterHtml(input.generatedAtLabel)}</div>
    <div>${escapeBulkRosterHtml(labels.filter)}: ${escapeBulkRosterHtml(input.filterLabel)}</div>
  </div>
</div>

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.total)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.batch.total))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.signed)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.batch.signedCount))} (${escapeBulkRosterHtml(String(input.batch.completionPct))}%)</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.pending)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.batch.pendingCount))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.declined)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.batch.declinedCount))}</div></div>
</div>

<h2>${escapeBulkRosterHtml(labels.tableHeading)}</h2>
<table>
<thead>
<tr>
  <th class="num">${escapeBulkRosterHtml(labels.colIdx)}</th>
  <th>${escapeBulkRosterHtml(labels.colStaff)}</th>
  <th>${escapeBulkRosterHtml(labels.colStatus)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colSent)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colSigned)}</th>
  <th>${escapeBulkRosterHtml(labels.colCert)}</th>
</tr>
</thead>
<tbody>
${rowsHtml}
</tbody>
</table>

${vySectionHtml}

<div class="signatures">
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigHr)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigOwner)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
</div>
</body>
</html>`;
}
