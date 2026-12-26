// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic audit timeline categorization, filtering, counting, and secret-free
// plain-text summary formatting for eSign Envelope Detail (Wave 41B, Slice 123, #12291).
// Operates strictly on already-authorized envelope events with 100% AI-off parity.

export const AUDIT_TIMELINE_CATEGORIES = [
  'all',
  'signing_otp',
  'comments_revisions',
  'payment_seal',
] as const;

export type AuditTimelineCategory = (typeof AUDIT_TIMELINE_CATEGORIES)[number];

export type AuditTimelineEventBucket = Exclude<AuditTimelineCategory, 'all'> | 'other';

export type AuditTimelineLocale = 'vi' | 'en';

export interface SignAuditTimelineEvent {
  readonly id: string;
  readonly seq: number;
  readonly eventType: string;
  readonly actorType: string;
  readonly actorLabel: string | null;
  readonly occurredAt: string;
  readonly hostUserId?: string | null | undefined;
  readonly payload?: unknown;
}

export interface AuditTimelineCounts {
  readonly all: number;
  readonly signing_otp: number;
  readonly comments_revisions: number;
  readonly payment_seal: number;
}

export interface FormatAuditTimelineSummaryInput {
  readonly envelopeTitle: string;
  readonly locale: AuditTimelineLocale;
  readonly events: readonly SignAuditTimelineEvent[];
  readonly category?: AuditTimelineCategory | undefined;
  readonly actorFilterLabel?: string | undefined;
  readonly totalEventCount?: number | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly envelopeStatus?: string | null | undefined;
  readonly resolveEventLabel?: ((event: SignAuditTimelineEvent) => string) | undefined;
  readonly formatTimestamp?: ((iso: string) => string) | undefined;
}

const SIGNING_OTP_EVENT_TYPES: ReadonlySet<string> = new Set([
  'envelope_sent',
  'link_created',
  'in_person_session_started',
  'signer_reminded',
  'signer_pre_expiry_reminded',
  'signer_auto_reminded',
  'reminder_schedule_updated',
  'signer_corrected',
  'signer_delegated',
  'signer_viewed',
  'signer_otp_verified',
  'signer_passcode_verified',
  'signer_passcode_failed',
  'signer_signed',
  'in_person_signed',
  'signer_declined',
  'envelope_decline_acknowledged',
  'send_scheduled',
  'send_schedule_cancelled',
  'scheduled_send_failed',
]);

const COMMENTS_REVISIONS_EVENT_TYPES: ReadonlySet<string> = new Set([
  'comment_added',
  'comment_replied',
  'comment_resolved',
  'revision_created',
  'document_added',
  'document_removed',
  'documents_reordered',
  'envelope_updated',
  'envelope_shared_summary_updated',
  'signer_added',
  'signer_removed',
  'signers_reordered',
  'fields_set',
  'attachment_uploaded',
  'approval_requested',
  'approval_step_approved',
  'approval_approved',
  'approval_changes_requested',
  'approval_withdrawn',
  'approval_reopened',
]);

const PAYMENT_SEAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'deposit_notice_recorded',
  'envelope_completed',
  'envelope_sealed',
  'envelope_seal_failed',
  'ca_requested',
  'ca_completed',
  'ca_failed',
]);

const SUMMARY_CATEGORY_LABELS: Record<AuditTimelineLocale, Record<AuditTimelineCategory, string>> = {
  vi: {
    all: 'Tất cả',
    signing_otp: 'Ký & OTP',
    comments_revisions: 'Góp ý & sửa đổi',
    payment_seal: 'Thanh toán & niêm phong',
  },
  en: {
    all: 'All',
    signing_otp: 'Signing & OTP',
    comments_revisions: 'Comments & revisions',
    payment_seal: 'Payment & seal',
  },
};

const SECRET_FRAGMENT_PATTERNS: readonly RegExp[] = [
  /\/-\/sign(?:\/d)?[?#/][^\s"'<>)\],;]+/gi,
  /\b(?:bearer)\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:token|access_token|refresh_token|sign_token|signing_token|session_token|api_key|apikey|secret)\s*[:=]\s*[^\s,;]+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:otp|otp_code|passcode|pin|pin_code)\s*[:=]\s*\d{4,12}\b/gi,
];

const SEALED_SHA_SHORT_LENGTH = 12;

const AUDIT_TIMESTAMP_FORMATTERS: Record<AuditTimelineLocale, Intl.DateTimeFormat> = {
  vi: new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }),
  en: new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }),
};

/**
 * Classifies an authorized eSign audit event into one of the three operational filter buckets
 * (`signing_otp`, `comments_revisions`, `payment_seal`) or `'other'` (shown under `'all'`).
 */
export function categorizeAuditEvent(
  eventOrType: Pick<SignAuditTimelineEvent, 'eventType'> | string,
): AuditTimelineEventBucket {
  const raw = typeof eventOrType === 'string' ? eventOrType : eventOrType.eventType;
  const normalized = raw.trim().toLowerCase();
  if (SIGNING_OTP_EVENT_TYPES.has(normalized)) return 'signing_otp';
  if (COMMENTS_REVISIONS_EVENT_TYPES.has(normalized)) return 'comments_revisions';
  if (PAYMENT_SEAL_EVENT_TYPES.has(normalized)) return 'payment_seal';
  return 'other';
}

/**
 * Filters an already-authorized audit timeline by category without mutating the source array.
 */
export function filterAuditTimeline<T extends Pick<SignAuditTimelineEvent, 'eventType'>>(
  events: readonly T[],
  category: AuditTimelineCategory,
): T[] {
  if (category === 'all') {
    return [...events];
  }
  return events.filter((ev) => categorizeAuditEvent(ev) === category);
}

/**
 * Computes live per-category counts in a single O(n) pass over already-authorized events.
 */
export function computeAuditTimelineCounts(
  events: readonly Pick<SignAuditTimelineEvent, 'eventType'>[],
): AuditTimelineCounts {
  let signingOtp = 0;
  let commentsRevisions = 0;
  let paymentSeal = 0;

  for (const ev of events) {
    const bucket = categorizeAuditEvent(ev);
    if (bucket === 'signing_otp') {
      signingOtp += 1;
    } else if (bucket === 'comments_revisions') {
      commentsRevisions += 1;
    } else if (bucket === 'payment_seal') {
      paymentSeal += 1;
    }
  }

  return {
    all: events.length,
    signing_otp: signingOtp,
    comments_revisions: commentsRevisions,
    payment_seal: paymentSeal,
  };
}

/**
 * Checks whether an event represents an expiry-extension update stored under
 * `reminder_schedule_updated` with `payload.kind === 'expiry_extended'`.
 */
export function isExpiryExtendedAuditEvent(event: Pick<SignAuditTimelineEvent, 'eventType' | 'payload'>): boolean {
  if (event.eventType !== 'reminder_schedule_updated') return false;
  const payloadKind =
    event.payload && typeof event.payload === 'object'
      ? (event.payload as { kind?: unknown }).kind
      : (event as { detail?: { kind?: unknown } }).detail?.kind;
  return payloadKind === 'expiry_extended';
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : value[i]!;
  }
  return out;
}

/**
 * Sanitizes a display string for single-line plain-text summary output:
 * strips control characters/newlines and redacts any accidental secret, token, OTP, or PIN fragments.
 */
export function sanitizeAuditSummaryText(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  let cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
  for (const pattern of SECRET_FRAGMENT_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  return cleaned;
}

/**
 * Extracts a short 12-character hex prefix from a sealed SHA-256 digest when valid.
 */
export function formatSealedShaShortCode(sha256: string | null | undefined): string | null {
  if (typeof sha256 !== 'string') return null;
  const trimmed = sha256.trim().toLowerCase();
  if (!/^[0-9a-f]{12,64}$/.test(trimmed)) return null;
  return trimmed.slice(0, SEALED_SHA_SHORT_LENGTH);
}

/**
 * Formats an ISO timestamp deterministically in Asia/Ho_Chi_Minh timezone for VI or EN output.
 */
export function formatAuditEventTimestamp(iso: string, locale: AuditTimelineLocale): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return sanitizeAuditSummaryText(iso);
  }
  return AUDIT_TIMESTAMP_FORMATTERS[locale].format(new Date(parsed));
}

function compareEventsChronologically(a: SignAuditTimelineEvent, b: SignAuditTimelineEvent): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  const timeA = Date.parse(a.occurredAt);
  const timeB = Date.parse(b.occurredAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Formats a clean, chronological, secret-free plain-text audit timeline summary for 1-click copy.
 * Never serializes raw event payloads, signing tokens, OTP codes, or PINs.
 */
export function formatAuditTimelineSummary(input: FormatAuditTimelineSummaryInput): string {
  const {
    envelopeTitle,
    locale,
    events,
    category = 'all',
    actorFilterLabel,
    totalEventCount,
    certificateCode,
    sealedSha256,
    envelopeStatus,
    resolveEventLabel,
    formatTimestamp,
  } = input;

  const filtered = filterAuditTimeline(events, category).sort(compareEventsChronologically);
  const cleanTitle = sanitizeAuditSummaryText(envelopeTitle) || (locale === 'vi' ? 'Tài liệu ký' : 'Signing envelope');
  const cleanCertCode = sanitizeAuditSummaryText(certificateCode);
  const shouldIncludeSeal = envelopeStatus === undefined || envelopeStatus === null || envelopeStatus === 'completed';
  const sealedShort = shouldIncludeSeal ? formatSealedShaShortCode(sealedSha256) : null;

  const cleanActorFilter = sanitizeAuditSummaryText(actorFilterLabel);
  const effectiveTotal =
    typeof totalEventCount === 'number' && totalEventCount >= filtered.length
      ? totalEventCount
      : events.length;

  const lines: string[] = [];

  if (locale === 'vi') {
    lines.push(`Tóm tắt nhật ký kiểm toán: ${cleanTitle}`);
    if (cleanActorFilter) {
      lines.push(`Bộ lọc tác nhân: ${cleanActorFilter} (${filtered.length}/${effectiveTotal} sự kiện)`);
    }
    if (category === 'all') {
      if (!cleanActorFilter) {
        lines.push(`Tổng số sự kiện: ${filtered.length}`);
      }
    } else {
      lines.push(`Bộ lọc: ${SUMMARY_CATEGORY_LABELS.vi[category]} (${filtered.length} sự kiện)`);
    }
    if (cleanCertCode) {
      lines.push(`Mã chứng thư: ${cleanCertCode}`);
    }
    if (sealedShort) {
      lines.push(`Mã niêm phong SHA-256 (rút gọn): ${sealedShort}`);
    }
  } else {
    lines.push(`Audit Timeline Summary: ${cleanTitle}`);
    if (cleanActorFilter) {
      lines.push(`Actor filter: ${cleanActorFilter} (${filtered.length}/${effectiveTotal} events)`);
    }
    if (category === 'all') {
      if (!cleanActorFilter) {
        lines.push(`Total events: ${filtered.length}`);
      }
    } else {
      lines.push(`Filter: ${SUMMARY_CATEGORY_LABELS.en[category]} (${filtered.length} events)`);
    }
    if (cleanCertCode) {
      lines.push(`Certificate code: ${cleanCertCode}`);
    }
    if (sealedShort) {
      lines.push(`Sealed SHA-256 (short): ${sealedShort}`);
    }
  }

  lines.push('');

  if (filtered.length === 0) {
    lines.push(locale === 'vi' ? '(Không có sự kiện nào trong mục này)' : '(No events in this category)');
    return lines.join('\n');
  }

  for (const ev of filtered) {
    const ts = sanitizeAuditSummaryText(
      formatTimestamp ? formatTimestamp(ev.occurredAt) : formatAuditEventTimestamp(ev.occurredAt, locale),
    );
    const rawLabel = resolveEventLabel ? resolveEventLabel(ev) : ev.eventType;
    const label = sanitizeAuditSummaryText(rawLabel) || sanitizeAuditSummaryText(ev.eventType);
    const actor = sanitizeAuditSummaryText(ev.actorLabel ?? ev.actorType) || sanitizeAuditSummaryText(ev.actorType);
    const hostSuffix = ev.hostUserId ? (locale === 'vi' ? ' [Ký tại quầy]' : ' [In-person]') : '';
    lines.push(`#${ev.seq} | ${ts} | ${label} | ${actor}${hostSuffix}`);
  }

  return lines.join('\n');
}
