// SPDX-License-Identifier: AGPL-3.0-only
// Wave 47C (Slice 156, #12732): Pure deterministic helpers for Envelope Audit Timeline
// Actor Filter & Printable/CSV Export (100% AI-off).
import {
  formatAuditEventTimestamp,
  sanitizeAuditSummaryText,
  type AuditTimelineLocale,
  type SignAuditTimelineEvent,
} from './audit-timeline-filter.ts';
import {
  getVietnamTodayYmd,
  sanitizeArchiveCsvCell,
} from '../../lib/sign-archive-organizer.ts';
import { escapeBulkRosterHtml } from '../../lib/sign-bulk-roster.ts';

export const AUDIT_TIMELINE_ACTOR_FILTERS = ['all', 'sender', 'signer', 'system_ca'] as const;

export type AuditTimelineActorFilter = (typeof AUDIT_TIMELINE_ACTOR_FILTERS)[number];

export type AuditTimelineActorGroup = Exclude<AuditTimelineActorFilter, 'all'>;

export interface SignAuditExportEvent extends SignAuditTimelineEvent {
  readonly documentSha256?: string | null | undefined;
  readonly eventHash?: string | null | undefined;
  readonly prevEventHash?: string | null | undefined;
}

export interface AuditActorCounts {
  readonly all: number;
  readonly sender: number;
  readonly signer: number;
  readonly system_ca: number;
}

export interface ExtractedAuditEventMetadata {
  readonly ip: string;
  readonly channel: string;
}

export interface BuildAuditTimelineCsvInput {
  readonly events: readonly SignAuditExportEvent[];
  readonly locale: AuditTimelineLocale;
  readonly actorFilter?: AuditTimelineActorFilter | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly resolveEventLabel?: ((event: SignAuditExportEvent) => string) | undefined;
  readonly formatTimestamp?: ((iso: string) => string) | undefined;
}

export interface BuildAuditTimelinePrintHtmlInput {
  readonly envelopeTitle: string;
  readonly envelopeStatus?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly events: readonly SignAuditExportEvent[];
  readonly actorFilter?: AuditTimelineActorFilter | undefined;
  readonly locale: AuditTimelineLocale;
  readonly generatedAtLabel?: string | undefined;
  readonly resolveEventLabel?: ((event: SignAuditExportEvent) => string) | undefined;
  readonly formatTimestamp?: ((iso: string) => string) | undefined;
}

const CSV_UTF8_BOM = '\uFEFF';
const METADATA_MAX_LENGTH = 120;
const SHORT_HASH_LENGTH = 16;

const CA_ONLY_EVENT_TYPES: ReadonlySet<string> = new Set([
  'ca_completed',
  'ca_failed',
  'envelope_sealed',
  'envelope_seal_failed',
]);

const ACTOR_GROUP_LABELS: Record<AuditTimelineLocale, Record<AuditTimelineActorFilter, string>> = {
  vi: {
    all: 'Tất cả',
    sender: 'Người gửi',
    signer: 'Người ký',
    system_ca: 'Hệ thống / CA',
  },
  en: {
    all: 'All',
    sender: 'Sender',
    signer: 'Signer',
    system_ca: 'System / CA',
  },
};

const IP_PAYLOAD_KEYS = ['ip', 'ipAddress', 'ip_address', 'clientIp', 'client_ip'] as const;
const IP_HASH_PAYLOAD_KEYS = ['ipHash', 'ip_hash'] as const;
const CHANNEL_PAYLOAD_KEYS = [
  'channel',
  'deliveryChannel',
  'delivery_channel',
  'otpChannel',
  'otp_channel',
  'caProvider',
  'ca_provider',
  'provider',
  'method',
  'via',
] as const;

function compareEventsChronologically(a: SignAuditExportEvent, b: SignAuditExportEvent): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  const timeA = Date.parse(a.occurredAt);
  const timeB = Date.parse(b.occurredAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Classifies an already-authorized audit event into one of the three actor groups:
 * `sender` (org user / sender actions), `signer` (external or in-person signer),
 * or `system_ca` (system jobs, sealing, CA callbacks, AI/automated actions).
 */
export function classifyAuditEventActor(
  event: Pick<SignAuditExportEvent, 'actorType' | 'eventType'>,
): AuditTimelineActorGroup {
  const actor = event.actorType.trim().toLowerCase();
  const evType = event.eventType.trim().toLowerCase();
  if (actor === 'signer') return 'signer';
  if (actor === 'user' || actor === 'sender') {
    if (CA_ONLY_EVENT_TYPES.has(evType)) return 'system_ca';
    return 'sender';
  }
  return 'system_ca';
}

/**
 * Computes per-actor-group counts in a single O(n) pass.
 */
export function computeAuditActorCounts(
  events: readonly Pick<SignAuditExportEvent, 'actorType' | 'eventType'>[],
): AuditActorCounts {
  let sender = 0;
  let signer = 0;
  let systemCa = 0;
  for (const ev of events) {
    const group = classifyAuditEventActor(ev);
    if (group === 'sender') {
      sender += 1;
    } else if (group === 'signer') {
      signer += 1;
    } else {
      systemCa += 1;
    }
  }
  return {
    all: events.length,
    sender,
    signer,
    system_ca: systemCa,
  };
}

/**
 * Filters events by actor group without mutating the source array.
 */
export function filterAuditEventsByActor<T extends Pick<SignAuditExportEvent, 'actorType' | 'eventType'>>(
  events: readonly T[],
  actorFilter: AuditTimelineActorFilter,
): T[] {
  if (actorFilter === 'all') {
    return [...events];
  }
  return events.filter((ev) => classifyAuditEventActor(ev) === actorFilter);
}

function readPayloadRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return payload as Record<string, unknown>;
}

function pickSafePayloadString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw !== 'string') continue;
    const cleaned = sanitizeAuditSummaryText(raw);
    if (cleaned) return cleaned.slice(0, METADATA_MAX_LENGTH);
  }
  return '';
}

/**
 * Extracts whitelisted, sanitized IP/network trace and channel/provider metadata from an
 * audit event without ever serializing raw payloads, tokens, OTP codes, or PINs.
 */
export function extractAuditEventMetadata(
  event: Pick<SignAuditExportEvent, 'payload' | 'hostUserId'>,
  locale: AuditTimelineLocale,
): ExtractedAuditEventMetadata {
  const record = readPayloadRecord(event.payload);
  let ip = '';
  let channel = '';

  if (record) {
    ip = pickSafePayloadString(record, IP_PAYLOAD_KEYS);
    if (!ip) {
      const ipHash = pickSafePayloadString(record, IP_HASH_PAYLOAD_KEYS);
      if (ipHash) {
        ip = /^[0-9a-f]{16,64}$/i.test(ipHash)
          ? `sha256:${ipHash.slice(0, 12).toLowerCase()}`
          : ipHash;
      }
    }
    channel = pickSafePayloadString(record, CHANNEL_PAYLOAD_KEYS);
  }

  if (!channel && event.hostUserId) {
    channel = locale === 'vi' ? 'Ký tại quầy' : 'In-person';
  }

  return { ip, channel };
}

function slugifyEnvelopeTitle(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return normalized || 'envelope';
}

export function auditTimelineCsvFilename(
  envelopeTitle: string,
  actorFilter: AuditTimelineActorFilter,
  todayYmd?: string,
): string {
  const slug = slugifyEnvelopeTitle(envelopeTitle);
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-audit-timeline-${slug}-${actorFilter}-${datePart}.csv`;
}

export function auditTimelinePrintFilename(
  envelopeTitle: string,
  actorFilter: AuditTimelineActorFilter,
  todayYmd?: string,
): string {
  const slug = slugifyEnvelopeTitle(envelopeTitle);
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  return `ludy-audit-timeline-${slug}-${actorFilter}-${datePart}.html`;
}

function formatValidSha256(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  if (!/^[0-9a-f]{12,64}$/.test(trimmed)) return '';
  return trimmed;
}

/**
 * Builds an Excel-safe UTF-8 BOM CSV with formula-injection neutralization (`sanitizeArchiveCsvCell`)
 * and CRLF line endings for the filtered audit timeline events.
 */
export function buildAuditTimelineCsv(input: BuildAuditTimelineCsvInput): string {
  const {
    events,
    locale,
    actorFilter = 'all',
    sourceSha256,
    sealedSha256,
    resolveEventLabel,
    formatTimestamp,
  } = input;

  const isEn = locale === 'en';
  const filtered = filterAuditEventsByActor(events, actorFilter).sort(compareEventsChronologically);
  const fallbackSha = formatValidSha256(sealedSha256) || formatValidSha256(sourceSha256);

  const headers = isEn
    ? [
        'Seq',
        'Timestamp (ICT)',
        'Event',
        'Actor group',
        'Actor',
        'Channel / Provider',
        'IP / Network trace',
        'Document SHA-256',
        'Event hash',
      ]
    : [
        'STT',
        'Thời gian (giờ VN)',
        'Sự kiện',
        'Nhóm tác nhân',
        'Người thực hiện',
        'Kênh / Nhà cung cấp',
        'Địa chỉ IP / Dấu vết mạng',
        'Mã băm tài liệu SHA-256',
        'Mã băm sự kiện',
      ];

  const lines: string[] = [headers.map(sanitizeArchiveCsvCell).join(',')];

  for (const ev of filtered) {
    const ts = sanitizeAuditSummaryText(
      formatTimestamp ? formatTimestamp(ev.occurredAt) : formatAuditEventTimestamp(ev.occurredAt, locale),
    );
    const label =
      sanitizeAuditSummaryText(resolveEventLabel ? resolveEventLabel(ev) : ev.eventType) ||
      sanitizeAuditSummaryText(ev.eventType);
    const actorGroup = classifyAuditEventActor(ev);
    const actorGroupLabel = ACTOR_GROUP_LABELS[locale][actorGroup];
    const actorDisplay =
      sanitizeAuditSummaryText(ev.actorLabel ?? ev.actorType) || sanitizeAuditSummaryText(ev.actorType);
    const meta = extractAuditEventMetadata(ev, locale);
    const docSha = formatValidSha256(ev.documentSha256) || fallbackSha;
    const eventHash = formatValidSha256(ev.eventHash);

    const cells = [
      String(ev.seq),
      ts,
      label,
      actorGroupLabel,
      actorDisplay,
      meta.channel,
      meta.ip,
      docSha,
      eventHash,
    ];
    lines.push(cells.map(sanitizeArchiveCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Builds a clean, self-contained 1-page printable A4 HTML audit summary sheet
 * using system colors (Canvas / CanvasText) and strict HTML escaping on all dynamic text.
 */
export function buildAuditTimelinePrintHtml(input: BuildAuditTimelinePrintHtmlInput): string {
  const {
    envelopeTitle,
    envelopeStatus,
    certificateCode,
    sourceSha256,
    sealedSha256,
    events,
    actorFilter = 'all',
    locale,
    generatedAtLabel,
    resolveEventLabel,
    formatTimestamp,
  } = input;

  const isEn = locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const counts = computeAuditActorCounts(events);
  const filtered = filterAuditEventsByActor(events, actorFilter).sort(compareEventsChronologically);
  const cleanTitle =
    sanitizeAuditSummaryText(envelopeTitle) || (isEn ? 'Signing envelope' : 'Hồ sơ ký điện tử');
  const cleanCert = sanitizeAuditSummaryText(certificateCode);
  const cleanStatus = sanitizeAuditSummaryText(envelopeStatus);
  const cleanSourceSha = formatValidSha256(sourceSha256);
  const cleanSealedSha = formatValidSha256(sealedSha256);
  const generatedLabel =
    sanitizeAuditSummaryText(generatedAtLabel) ||
    formatAuditEventTimestamp(new Date().toISOString(), locale);
  const filterLabel = ACTOR_GROUP_LABELS[locale][actorFilter];

  const heading = isEn
    ? 'Envelope Audit Timeline Summary'
    : 'Bản tóm tắt nhật ký kiểm toán hồ sơ ký';

  const labels = isEn
    ? {
        document: 'Document',
        certificate: 'Certificate code',
        status: 'Status',
        filter: 'Actor filter',
        generatedAt: 'Generated (ICT)',
        sourceHash: 'Source SHA-256',
        sealedHash: 'Sealed SHA-256',
        kpiShown: 'Shown events',
        kpiSender: 'Sender',
        kpiSigner: 'Signer',
        kpiSystem: 'System / CA',
        colSeq: '#',
        colTime: 'Timestamp (ICT)',
        colEvent: 'Event',
        colActor: 'Actor',
        colChannel: 'Channel / Provider',
        colIp: 'IP / Trace',
        colHash: 'Event hash',
        empty: 'No audit events match the selected actor filter.',
        sigPrepared: 'Prepared by',
        sigReviewed: 'Reviewed by',
        sigHint: '(Sign and print full name)',
      }
    : {
        document: 'Tài liệu',
        certificate: 'Mã chứng thư',
        status: 'Trạng thái',
        filter: 'Bộ lọc tác nhân',
        generatedAt: 'Xuất lúc (giờ VN)',
        sourceHash: 'SHA-256 bản gốc',
        sealedHash: 'SHA-256 bản niêm phong',
        kpiShown: 'Sự kiện hiển thị',
        kpiSender: 'Người gửi',
        kpiSigner: 'Người ký',
        kpiSystem: 'Hệ thống / CA',
        colSeq: 'STT',
        colTime: 'Thời gian (giờ VN)',
        colEvent: 'Sự kiện',
        colActor: 'Tác nhân',
        colChannel: 'Kênh / Nhà cung cấp',
        colIp: 'IP / Dấu vết mạng',
        colHash: 'Mã băm sự kiện',
        empty: 'Không có sự kiện kiểm toán nào khớp bộ lọc tác nhân.',
        sigPrepared: 'Người lập bản in',
        sigReviewed: 'Người kiểm tra / Duyệt',
        sigHint: '(Ký và ghi rõ họ tên)',
      };

  const rowsHtml =
    filtered.length === 0
      ? `<tr><td colspan="7" class="empty">${escapeBulkRosterHtml(labels.empty)}</td></tr>`
      : filtered
          .map((ev) => {
            const ts = sanitizeAuditSummaryText(
              formatTimestamp
                ? formatTimestamp(ev.occurredAt)
                : formatAuditEventTimestamp(ev.occurredAt, locale),
            );
            const label =
              sanitizeAuditSummaryText(resolveEventLabel ? resolveEventLabel(ev) : ev.eventType) ||
              sanitizeAuditSummaryText(ev.eventType);
            const actorGroupLabel = ACTOR_GROUP_LABELS[locale][classifyAuditEventActor(ev)];
            const actorDisplay =
              sanitizeAuditSummaryText(ev.actorLabel ?? ev.actorType) ||
              sanitizeAuditSummaryText(ev.actorType);
            const meta = extractAuditEventMetadata(ev, locale);
            const hashFull = formatValidSha256(ev.eventHash);
            const hashDisplay = hashFull ? hashFull.slice(0, SHORT_HASH_LENGTH) : '-';

            return `<tr>
  <td class="num">#${escapeBulkRosterHtml(String(ev.seq))}</td>
  <td class="num">${escapeBulkRosterHtml(ts)}</td>
  <td><strong>${escapeBulkRosterHtml(label)}</strong></td>
  <td><div>${escapeBulkRosterHtml(actorDisplay)}</div><div class="sub-cell">${escapeBulkRosterHtml(actorGroupLabel)}</div></td>
  <td>${escapeBulkRosterHtml(meta.channel || '-')}</td>
  <td class="mono">${escapeBulkRosterHtml(meta.ip || '-')}</td>
  <td class="mono">${escapeBulkRosterHtml(hashDisplay)}</td>
</tr>`;
          })
          .join('\n');

  const hashLines: string[] = [];
  if (cleanSealedSha) {
    hashLines.push(
      `<div><span class="hash-label">${escapeBulkRosterHtml(labels.sealedHash)}:</span> <span class="mono hash">${escapeBulkRosterHtml(cleanSealedSha)}</span></div>`,
    );
  }
  if (cleanSourceSha) {
    hashLines.push(
      `<div><span class="hash-label">${escapeBulkRosterHtml(labels.sourceHash)}:</span> <span class="mono hash">${escapeBulkRosterHtml(cleanSourceSha)}</span></div>`,
    );
  }
  const hashesSectionHtml =
    hashLines.length > 0 ? `<div class="hashes">${hashLines.join('\n')}</div>` : '';

  const certHtml = cleanCert
    ? `<div class="sub">${escapeBulkRosterHtml(labels.certificate)}: <span class="mono">${escapeBulkRosterHtml(cleanCert)}</span></div>`
    : '';
  const statusHtml = cleanStatus
    ? `<div>${escapeBulkRosterHtml(labels.status)}: ${escapeBulkRosterHtml(cleanStatus)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeBulkRosterHtml(`${heading} - ${cleanTitle}`)}</title>
<style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 14px; font-size: 11px; line-height: 1.38; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; border-bottom: 2px solid currentColor; padding-bottom: 8px; margin-bottom: 10px; }
h1 { margin: 0 0 3px; font-size: 15px; font-weight: 700; }
.sub { font-size: 11px; opacity: 0.85; }
.meta { text-align: right; font-size: 10.5px; opacity: 0.85; }
.hashes { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 6px 8px; margin-bottom: 10px; font-size: 10px; display: flex; flex-direction: column; gap: 3px; }
.hash-label { font-weight: 600; }
.hash { word-break: break-all; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; margin-bottom: 10px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 5px 7px; }
.kpi-label { font-size: 9.5px; opacity: 0.72; }
.kpi-value { font-size: 13px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 4px 6px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 10px; }
.sub-cell { font-size: 9.5px; opacity: 0.72; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.5px; }
td.empty { text-align: center; opacity: 0.7; padding: 12px; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; margin-top: 18px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 11px; }
.sig-hint { font-size: 10px; opacity: 0.72; margin-top: 2px; margin-bottom: 34px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <h1>${escapeBulkRosterHtml(heading)}</h1>
    <div class="sub"><strong>${escapeBulkRosterHtml(labels.document)}: ${escapeBulkRosterHtml(cleanTitle)}</strong></div>
    ${certHtml}
  </div>
  <div class="meta">
    ${statusHtml}
    <div>${escapeBulkRosterHtml(labels.filter)}: ${escapeBulkRosterHtml(filterLabel)}</div>
    <div>${escapeBulkRosterHtml(labels.generatedAt)}: ${escapeBulkRosterHtml(generatedLabel)}</div>
  </div>
</div>

${hashesSectionHtml}

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.kpiShown)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(filtered.length))}/${escapeBulkRosterHtml(String(counts.all))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.kpiSender)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(counts.sender))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.kpiSigner)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(counts.signer))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.kpiSystem)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(counts.system_ca))}</div></div>
</div>

<table>
<thead>
<tr>
  <th class="num">${escapeBulkRosterHtml(labels.colSeq)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colTime)}</th>
  <th>${escapeBulkRosterHtml(labels.colEvent)}</th>
  <th>${escapeBulkRosterHtml(labels.colActor)}</th>
  <th>${escapeBulkRosterHtml(labels.colChannel)}</th>
  <th>${escapeBulkRosterHtml(labels.colIp)}</th>
  <th>${escapeBulkRosterHtml(labels.colHash)}</th>
</tr>
</thead>
<tbody>
${rowsHtml}
</tbody>
</table>

<div class="signatures">
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigPrepared)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeBulkRosterHtml(labels.sigReviewed)}</div>
    <div class="sig-hint">${escapeBulkRosterHtml(labels.sigHint)}</div>
  </div>
</div>
</body>
</html>`;
}
