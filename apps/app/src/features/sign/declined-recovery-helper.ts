// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Declined & Voided Envelope Recovery Helper Card
// (Wave 49C, Slice 166, #12812). Extracts actor, ICT (Asia/Ho_Chi_Minh) timestamp,
// sanitized reason from existing envelope/audit data, and formats a copyable VI/EN
// Zalo/Email clarification message. Zero React imports, zero AI calls, zero schema changes.
import { formatIctDateTime } from '../../lib/sign-business-hours.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';

export const DECLINED_RECOVERY_STATUSES = ['declined', 'voided'] as const;

export type DeclinedRecoveryStatus = (typeof DECLINED_RECOVERY_STATUSES)[number];

export type DeclinedRecoveryLocale = 'vi' | 'en';

export type DeclinedRecoveryVoidReasonCode = 'bulk_send_cancelled' | 'superseded_by_revision';

export const MAX_SANITIZED_REASON_LENGTH = 280;
const MAX_SANITIZED_ACTOR_NAME_LENGTH = 120;
const MAX_SANITIZED_ACTOR_ROLE_LENGTH = 80;
const MAX_SANITIZED_TITLE_LENGTH = 160;

export interface DeclinedRecoverySignerLike {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: string | null | undefined;
  readonly status: string;
  readonly declinedAt?: string | null | undefined;
  readonly declineReason?: string | null | undefined;
}

export interface DeclinedRecoveryAuditEventLike {
  readonly id?: string | undefined;
  readonly seq?: number | undefined;
  readonly eventType: string;
  readonly actorType?: string | null | undefined;
  readonly actorLabel?: string | null | undefined;
  readonly signerId?: string | null | undefined;
  readonly occurredAt: string;
  readonly payload?: unknown;
}

export interface DeclinedRecoveryInput {
  readonly status: string;
  readonly sourceKind?: string | null | undefined;
  readonly envelopeTitle: string;
  readonly declinedAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly voidReason?: string | null | undefined;
  readonly signers?: readonly DeclinedRecoverySignerLike[] | undefined;
  readonly events?: readonly DeclinedRecoveryAuditEventLike[] | undefined;
  readonly locale?: DeclinedRecoveryLocale | undefined;
}

export interface DeclinedRecoverySummary {
  readonly status: DeclinedRecoveryStatus;
  readonly actorName: string | null;
  readonly actorRole: string | null;
  readonly occurredAtIso: string | null;
  readonly occurredAtIct: string | null;
  readonly reason: string | null;
  readonly voidReasonCode: DeclinedRecoveryVoidReasonCode | null;
  readonly clarificationMessage: string;
}

export function isDeclinedOrVoidedStatus(status: string): status is DeclinedRecoveryStatus {
  return status === 'declined' || status === 'voided';
}

function stripControlAndBidiChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
      continue;
    }
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += input[i];
  }
  return out;
}

/**
 * Strips control characters, bidirectional override characters, and collapses whitespace
 * so untrusted decline/void notes, titles, and actor names render safely in cards and messages.
 */
export function sanitizeRecoveryText(
  raw: string | null | undefined,
  maxLength = MAX_SANITIZED_REASON_LENGTH,
): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlAndBidiChars(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const safeMax = Math.max(4, maxLength);
  if (cleaned.length <= safeMax) return cleaned;
  return `${cleaned.slice(0, safeMax - 3).trimEnd()}...`;
}

/**
 * Formats an ISO timestamp strictly in Vietnam ICT (Asia/Ho_Chi_Minh, UTC+7).
 */
export function formatDeclinedRecoveryIct(
  iso: string | null | undefined,
  locale: DeclinedRecoveryLocale,
): string | null {
  if (!iso) return null;
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return null;
  return formatIctDateTime(parsedMs, locale);
}

function classifyVoidReasonCode(reason: string | null): DeclinedRecoveryVoidReasonCode | null {
  if (!reason) return null;
  const normalized = reason.trim().toLowerCase();
  if (normalized === 'bulk_send_cancelled') return 'bulk_send_cancelled';
  if (normalized === 'superseded by revision' || normalized === 'superseded_by_revision') {
    return 'superseded_by_revision';
  }
  return null;
}

function localizeVoidReasonCode(
  code: DeclinedRecoveryVoidReasonCode,
  locale: DeclinedRecoveryLocale,
): string {
  if (code === 'bulk_send_cancelled') {
    return locale === 'en' ? 'Bulk send batch was cancelled' : 'Đợt gửi hàng loạt đã bị hủy';
  }
  return locale === 'en' ? 'Superseded by a newer revision' : 'Đã thay thế bởi phiên bản mới hơn';
}

function extractPayloadReason(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ['reason', 'declineReason', 'voidReason', 'note']) {
    const candidate = record[key];
    if (typeof candidate === 'string') {
      const sanitized = sanitizeRecoveryText(candidate);
      if (sanitized) return sanitized;
    }
  }
  return null;
}

function pickLatestMatchingEvent(
  events: readonly DeclinedRecoveryAuditEventLike[],
  eventTypes: ReadonlySet<string>,
): DeclinedRecoveryAuditEventLike | null {
  let best: DeclinedRecoveryAuditEventLike | null = null;
  let bestSeq = -Infinity;
  let bestTime = -Infinity;

  for (const ev of events) {
    if (!eventTypes.has(ev.eventType)) continue;
    const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : -Infinity;
    const parsedTime = Date.parse(ev.occurredAt);
    const time = Number.isFinite(parsedTime) ? parsedTime : -Infinity;

    if (
      best === null ||
      seq > bestSeq ||
      (seq === bestSeq && time >= bestTime)
    ) {
      best = ev;
      bestSeq = seq;
      bestTime = time;
    }
  }

  return best;
}

function resolveActorRoleLabel(
  roleLabel: string | null | undefined,
  signerRole: string | null | undefined,
  actorType: string | null | undefined,
  locale: DeclinedRecoveryLocale,
): string | null {
  const customRole = sanitizeRecoveryText(roleLabel, MAX_SANITIZED_ACTOR_ROLE_LENGTH);
  if (customRole) return customRole;

  if (signerRole === 'approver') {
    return locale === 'en' ? 'Approver' : 'Người phê duyệt';
  }
  if (signerRole === 'signer') {
    return locale === 'en' ? 'Signer' : 'Người ký';
  }
  if (actorType === 'system') {
    return locale === 'en' ? 'System' : 'Hệ thống';
  }
  if (actorType === 'user' || actorType === 'member') {
    return locale === 'en' ? 'Internal staff' : 'Nội bộ';
  }
  if (actorType === 'signer') {
    return locale === 'en' ? 'Signer' : 'Người ký';
  }
  return null;
}

const DECLINED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'signer_declined',
  'envelope_declined',
]);

const VOIDED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'envelope_voided',
  'voided',
]);

export interface BuildClarificationMessageInput {
  readonly status: DeclinedRecoveryStatus;
  readonly envelopeTitle: string;
  readonly actorName: string | null;
  readonly occurredAtIct: string | null;
  readonly reason: string | null;
  readonly voidReasonCode: DeclinedRecoveryVoidReasonCode | null;
  readonly locale: DeclinedRecoveryLocale;
}

/**
 * Builds a concise, copy-ready Zalo/Email clarification message in Vietnamese or English.
 * Strictly deterministic (zero AI calls) and free of secrets, signing tokens, or em/en dashes.
 */
export function buildDeclinedClarificationMessage(
  input: BuildClarificationMessageInput,
): string {
  const locale: DeclinedRecoveryLocale = input.locale === 'en' ? 'en' : 'vi';
  const safeTitle =
    sanitizeRecoveryText(input.envelopeTitle, MAX_SANITIZED_TITLE_LENGTH) ??
    (locale === 'en' ? 'eSign envelope' : 'Hồ sơ ký điện tử');
  const safeActor = sanitizeRecoveryText(input.actorName, MAX_SANITIZED_ACTOR_NAME_LENGTH);
  const displayReason = input.voidReasonCode
    ? localizeVoidReasonCode(input.voidReasonCode, locale)
    : sanitizeRecoveryText(input.reason, MAX_SANITIZED_REASON_LENGTH);

  if (input.status === 'declined') {
    if (locale === 'en') {
      const greeting = safeActor ? `Hello ${safeActor},` : 'Hello,';
      const timeSuffix = input.occurredAtIct ? ` at ${input.occurredAtIct}` : '';
      const lines = [
        greeting,
        `The document "${safeTitle}" was marked as declined${timeSuffix}.`,
      ];
      if (displayReason) {
        lines.push(`Recorded reason: "${displayReason}".`);
      }
      lines.push(
        'Could you please confirm the updates needed so we can prepare and send a fresh draft? Thank you!',
      );
      return lines.join('\n');
    }

    const greeting = safeActor ? `Chào anh/chị ${safeActor},` : 'Chào anh/chị,';
    const timeSuffix = input.occurredAtIct ? ` lúc ${input.occurredAtIct}` : '';
    const lines = [
      greeting,
      `Hồ sơ "${safeTitle}" đã được ghi nhận từ chối${timeSuffix}.`,
    ];
    if (displayReason) {
      lines.push(`Lý do ghi nhận: "${displayReason}".`);
    }
    lines.push(
      'Anh/chị vui lòng xác nhận các nội dung cần điều chỉnh để bên em cập nhật và gửi lại bản nháp mới nhé. Xin cảm ơn anh/chị!',
    );
    return lines.join('\n');
  }

  if (locale === 'en') {
    const timeSuffix = input.occurredAtIct ? ` at ${input.occurredAtIct}` : '';
    const lines = [
      'Hello,',
      `The document "${safeTitle}" was voided${timeSuffix} so we can update the details.`,
    ];
    if (displayReason) {
      lines.push(`Recorded reason: "${displayReason}".`);
    }
    lines.push(
      'We will prepare and send a fresh copy shortly. Please let us know if any other changes are needed. Thank you!',
    );
    return lines.join('\n');
  }

  const timeSuffix = input.occurredAtIct ? ` lúc ${input.occurredAtIct}` : '';
  const lines = [
    'Chào anh/chị,',
    `Hồ sơ "${safeTitle}" đã được hủy${timeSuffix} để điều chỉnh lại thông tin.`,
  ];
  if (displayReason) {
    lines.push(`Lý do ghi nhận: "${displayReason}".`);
  }
  lines.push(
    'Bên em sẽ cập nhật và gửi lại bản mới trong thời gian sớm nhất. Nếu cần điều chỉnh thêm nội dung nào, anh/chị vui lòng phản hồi giúp bên em nhé. Xin cảm ơn!',
  );
  return lines.join('\n');
}

/**
 * Extracts structured recovery metadata (actor, role, ICT timestamp, sanitized reason,
 * and copyable Zalo/Email clarification message) for a declined or voided envelope.
 * Returns null for any other envelope status.
 */
export function buildDeclinedRecoverySummary(
  input: DeclinedRecoveryInput,
): DeclinedRecoverySummary | null {
  if (!isDeclinedOrVoidedStatus(input.status)) {
    return null;
  }
  if (input.sourceKind && isConfidentialSignSourceKind(input.sourceKind)) {
    return null;
  }

  const locale: DeclinedRecoveryLocale = input.locale === 'en' ? 'en' : 'vi';
  const signers = input.signers ?? [];
  const events = input.events ?? [];

  if (input.status === 'declined') {
    const declineEvent = pickLatestMatchingEvent(events, DECLINED_EVENT_TYPES);
    const declinedSigners = signers.filter((signer) => signer.status === 'declined');
    const matchedSigner =
      (declineEvent?.signerId
        ? declinedSigners.find((signer) => signer.id === declineEvent.signerId)
        : undefined) ??
      declinedSigners.find((signer) => Boolean(signer.declineReason || signer.declinedAt)) ??
      declinedSigners[0] ??
      null;

    const actorName =
      sanitizeRecoveryText(matchedSigner?.name, MAX_SANITIZED_ACTOR_NAME_LENGTH) ??
      sanitizeRecoveryText(declineEvent?.actorLabel, MAX_SANITIZED_ACTOR_NAME_LENGTH);
    const actorRole = resolveActorRoleLabel(
      matchedSigner?.roleLabel,
      matchedSigner?.signerRole,
      declineEvent?.actorType,
      locale,
    );
    const occurredAtIso =
      matchedSigner?.declinedAt ?? declineEvent?.occurredAt ?? input.declinedAt ?? null;
    const occurredAtIct = formatDeclinedRecoveryIct(occurredAtIso, locale);
    const reason =
      sanitizeRecoveryText(matchedSigner?.declineReason, MAX_SANITIZED_REASON_LENGTH) ??
      extractPayloadReason(declineEvent?.payload);

    const clarificationMessage = buildDeclinedClarificationMessage({
      status: 'declined',
      envelopeTitle: input.envelopeTitle,
      actorName,
      occurredAtIct,
      reason,
      voidReasonCode: null,
      locale,
    });

    return {
      status: 'declined',
      actorName,
      actorRole,
      occurredAtIso,
      occurredAtIct,
      reason,
      voidReasonCode: null,
      clarificationMessage,
    };
  }

  const voidEvent = pickLatestMatchingEvent(events, VOIDED_EVENT_TYPES);
  const actorName = sanitizeRecoveryText(voidEvent?.actorLabel, MAX_SANITIZED_ACTOR_NAME_LENGTH);
  const actorRole = resolveActorRoleLabel(null, null, voidEvent?.actorType, locale);
  const occurredAtIso = input.voidedAt ?? voidEvent?.occurredAt ?? null;
  const occurredAtIct = formatDeclinedRecoveryIct(occurredAtIso, locale);
  const reason =
    sanitizeRecoveryText(input.voidReason, MAX_SANITIZED_REASON_LENGTH) ??
    extractPayloadReason(voidEvent?.payload);
  const voidReasonCode = classifyVoidReasonCode(reason);

  const clarificationMessage = buildDeclinedClarificationMessage({
    status: 'voided',
    envelopeTitle: input.envelopeTitle,
    actorName,
    occurredAtIct,
    reason,
    voidReasonCode,
    locale,
  });

  return {
    status: 'voided',
    actorName,
    actorRole,
    occurredAtIso,
    occurredAtIct,
    reason,
    voidReasonCode,
    clarificationMessage,
  };
}
