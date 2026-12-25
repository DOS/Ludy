// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helper for Per-Signer Delivery Channel & Signing Link Health Card (#12861, Wave 50C Slice 171).
// Zero React imports, zero LLM calls, 100% AI-off.
import { formatIctDateTime } from '../../lib/sign-business-hours.ts';
import type { SignDeliveryMode, SignRoutingMode, SignSignerRole, SignSignerStatus } from '../../lib/sign-fields.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';

export type DeliveryHealthLocale = 'vi' | 'en';

export type SignerHealthStatus =
  | 'signed'
  | 'viewed'
  | 'waiting'
  | 'next_in_order'
  | 'declined'
  | 'expired'
  | 'voided';

export type SignerDeliveryChannel = 'email' | 'zalo_link' | 'in_person';

export type SignerActivityKind =
  | 'signed'
  | 'declined'
  | 'viewed'
  | 'otp_verified'
  | 'reminded'
  | 'none';

export type DeliveryHealthValidityKind = 'none' | 'expired' | 'hours' | 'days';

export interface SignerDeliveryHealthInputSigner {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole: SignSignerRole;
  readonly routingOrder: number;
  readonly deliveryMode: SignDeliveryMode | 'in_person';
  readonly inPerson?: boolean | undefined;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly status: SignSignerStatus;
  readonly userId?: string | null | undefined;
  readonly requireEmailOtp?: boolean | undefined;
  readonly viewedAt?: string | null | undefined;
  readonly signedAt?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly otpVerifiedAt?: string | null | undefined;
  readonly tokenLastRemindedAt?: string | null | undefined;
  readonly preExpiryRemindedAt?: string | null | undefined;
  readonly lastAutoRemindedAt?: string | null | undefined;
  readonly preExpiryRemindStatus?: string | null | undefined;
}

export interface SignerDeliveryHealthInput {
  readonly envelopeTitle: string;
  readonly status: string;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly signers: readonly SignerDeliveryHealthInputSigner[];
  readonly canManageLinks: boolean;
  readonly currentUserId?: string | null | undefined;
  readonly activeInPersonSignerId?: string | null | undefined;
  readonly locale: DeliveryHealthLocale;
  readonly nowMs?: number | undefined;
}

export interface SignerDeliveryHealthRow {
  readonly id: string;
  readonly name: string;
  readonly roleLabel: string | null;
  readonly routingOrder: number;
  readonly statusPill: SignerHealthStatus;
  readonly isCurrentTurn: boolean;
  readonly channel: SignerDeliveryChannel;
  readonly contactSummary: string | null;
  readonly requireEmailOtp: boolean;
  readonly deliveryIssue: boolean;
  readonly lastActivityKind: SignerActivityKind;
  readonly lastActivityAtIso: string | null;
  readonly lastActivityIct: string | null;
  readonly canCopyLink: boolean;
}

export interface DeliveryHealthValidityWindow {
  readonly kind: DeliveryHealthValidityKind;
  readonly remainingMs: number | null;
  readonly hoursRemaining: number | null;
  readonly daysRemaining: number | null;
  readonly isExpiringSoon: boolean;
  readonly expiresAtIct: string | null;
}

export interface SignerDeliveryHealthModel {
  readonly eligible: boolean;
  readonly confidentialSharingReminder: boolean;
  readonly validity: DeliveryHealthValidityWindow;
  readonly rows: readonly SignerDeliveryHealthRow[];
  readonly totalActionable: number;
  readonly signedCount: number;
  readonly viewedCount: number;
  readonly waitingCount: number;
  readonly nextInOrderCount: number;
  readonly ccCount: number;
}

export interface SafeDeliveryStatusSummaryResult {
  readonly allowed: boolean;
  readonly text: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EXPIRING_SOON_MS = 48 * HOUR_MS;

export function isDeliveryHealthEligibleStatus(status: string): boolean {
  return status === 'sent' || status === 'in_progress';
}

export function resolveSignerDeliveryChannel(
  signer: Pick<SignerDeliveryHealthInputSigner, 'id' | 'deliveryMode' | 'inPerson'>,
  activeInPersonSignerId?: string | null,
): SignerDeliveryChannel {
  if (
    signer.inPerson === true ||
    signer.deliveryMode === 'in_person' ||
    (activeInPersonSignerId != null && signer.id === activeInPersonSignerId)
  ) {
    return 'in_person';
  }
  if (signer.deliveryMode === 'email') {
    return 'email';
  }
  return 'zalo_link';
}

function parseValidTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveSignerLastActivity(
  signer: Pick<
    SignerDeliveryHealthInputSigner,
    | 'signedAt'
    | 'declinedAt'
    | 'viewedAt'
    | 'otpVerifiedAt'
    | 'tokenLastRemindedAt'
    | 'preExpiryRemindedAt'
    | 'lastAutoRemindedAt'
  >,
  locale: DeliveryHealthLocale,
): {
  kind: SignerActivityKind;
  atIso: string | null;
  ictText: string | null;
} {
  const candidates: Array<{ kind: Exclude<SignerActivityKind, 'none'>; iso: string | null | undefined; ms: number }> = [];

  const pushIfValid = (kind: Exclude<SignerActivityKind, 'none'>, iso: string | null | undefined) => {
    const ms = parseValidTimestamp(iso);
    if (ms !== null && iso) {
      candidates.push({ kind, iso, ms });
    }
  };

  pushIfValid('signed', signer.signedAt);
  pushIfValid('declined', signer.declinedAt);
  pushIfValid('viewed', signer.viewedAt);
  pushIfValid('otp_verified', signer.otpVerifiedAt);
  pushIfValid('reminded', signer.tokenLastRemindedAt);
  pushIfValid('reminded', signer.preExpiryRemindedAt);
  pushIfValid('reminded', signer.lastAutoRemindedAt);

  if (candidates.length === 0) {
    return { kind: 'none', atIso: null, ictText: null };
  }

  let latest = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const current = candidates[i]!;
    if (current.ms > latest.ms) {
      latest = current;
    }
  }

  return {
    kind: latest.kind,
    atIso: latest.iso ?? null,
    ictText: formatIctDateTime(latest.ms, locale),
  };
}

export function computeDeliveryValidityWindow(
  expiresAt: string | null | undefined,
  locale: DeliveryHealthLocale,
  nowMs: number = Date.now(),
): DeliveryHealthValidityWindow {
  const expiresMs = parseValidTimestamp(expiresAt);
  if (expiresMs === null) {
    return {
      kind: 'none',
      remainingMs: null,
      hoursRemaining: null,
      daysRemaining: null,
      isExpiringSoon: false,
      expiresAtIct: null,
    };
  }

  const remainingMs = expiresMs - nowMs;
  const expiresAtIct = formatIctDateTime(expiresMs, locale);
  if (remainingMs <= 0) {
    return {
      kind: 'expired',
      remainingMs: 0,
      hoursRemaining: 0,
      daysRemaining: 0,
      isExpiringSoon: true,
      expiresAtIct,
    };
  }

  if (remainingMs < DAY_MS) {
    const hoursRemaining = Math.max(1, Math.ceil(remainingMs / HOUR_MS));
    return {
      kind: 'hours',
      remainingMs,
      hoursRemaining,
      daysRemaining: 0,
      isExpiringSoon: true,
      expiresAtIct,
    };
  }

  const daysRemaining = Math.max(1, Math.ceil(remainingMs / DAY_MS));
  return {
    kind: 'days',
    remainingMs,
    hoursRemaining: Math.ceil(remainingMs / HOUR_MS),
    daysRemaining,
    isExpiringSoon: remainingMs <= EXPIRING_SOON_MS,
    expiresAtIct,
  };
}

function sanitizeLine(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function computeSignerDeliveryHealth(input: SignerDeliveryHealthInput): SignerDeliveryHealthModel {
  const nowMs = input.nowMs ?? Date.now();
  const eligible = isDeliveryHealthEligibleStatus(input.status);
  const confidentialSharingReminder = isConfidentialSignSourceKind(input.sourceKind ?? '');
  const validity = computeDeliveryValidityWindow(input.expiresAt, input.locale, nowMs);
  const isExpired = validity.kind === 'expired';

  let ccCount = 0;
  const actionableIndexed: Array<{ signer: SignerDeliveryHealthInputSigner; index: number }> = [];

  for (let i = 0; i < input.signers.length; i += 1) {
    const signer = input.signers[i]!;
    if (signer.signerRole === 'cc') {
      ccCount += 1;
    } else {
      actionableIndexed.push({ signer, index: i });
    }
  }

  if (input.routingMode === 'sequential') {
    actionableIndexed.sort((a, b) => {
      if (a.signer.routingOrder !== b.signer.routingOrder) {
        return a.signer.routingOrder - b.signer.routingOrder;
      }
      return a.index - b.index;
    });
  }

  const hasExplicitSequentialActive =
    input.routingMode === 'sequential' &&
    actionableIndexed.some(({ signer }) => signer.status === 'pending' || signer.status === 'viewed');
  const fallbackWaitingOrder =
    input.routingMode === 'sequential' && !hasExplicitSequentialActive
      ? (actionableIndexed.find(({ signer }) => signer.status === 'waiting')?.signer.routingOrder ?? null)
      : null;

  let signedCount = 0;
  let viewedCount = 0;
  let waitingCount = 0;
  let nextInOrderCount = 0;

  const rows: SignerDeliveryHealthRow[] = actionableIndexed.map(({ signer }) => {
    const isCurrentTurn =
      input.routingMode === 'sequential' &&
      (hasExplicitSequentialActive
        ? signer.status === 'pending' || signer.status === 'viewed'
        : fallbackWaitingOrder !== null &&
          signer.status === 'waiting' &&
          signer.routingOrder === fallbackWaitingOrder);

    let statusPill: SignerHealthStatus;
    if (signer.status === 'signed') {
      statusPill = 'signed';
      signedCount += 1;
    } else if (signer.status === 'viewed') {
      statusPill = 'viewed';
      viewedCount += 1;
    } else if (signer.status === 'declined') {
      statusPill = 'declined';
    } else if (signer.status === 'expired') {
      statusPill = 'expired';
    } else if (signer.status === 'voided') {
      statusPill = 'voided';
    } else if (isCurrentTurn) {
      statusPill = 'next_in_order';
      nextInOrderCount += 1;
    } else {
      statusPill = 'waiting';
      waitingCount += 1;
    }

    const channel = resolveSignerDeliveryChannel(signer, input.activeInPersonSignerId);
    const activity = resolveSignerLastActivity(signer, input.locale);

    const trimmedEmail = signer.email?.trim() || null;
    const trimmedPhone = signer.phone?.trim() || null;
    const contactSummary =
      channel === 'email'
        ? (trimmedEmail ?? trimmedPhone)
        : (trimmedPhone ?? trimmedEmail);

    const deliveryIssue =
      channel === 'email' &&
      (signer.preExpiryRemindStatus === 'bounced' ||
        signer.preExpiryRemindStatus === 'failed' ||
        signer.preExpiryRemindStatus === 'complained' ||
        signer.preExpiryRemindStatus === 'suppressed');

    const lockedToOtherInternalUser = Boolean(
      signer.userId && signer.userId !== input.currentUserId,
    );
    const signerLinkReady = signer.status === 'pending' || signer.status === 'viewed';
    const canCopyLink =
      eligible &&
      input.canManageLinks &&
      !isExpired &&
      signerLinkReady &&
      !lockedToOtherInternalUser;

    return {
      id: signer.id,
      name: signer.name,
      roleLabel: signer.roleLabel?.trim() || null,
      routingOrder: signer.routingOrder,
      statusPill,
      isCurrentTurn,
      channel,
      contactSummary,
      requireEmailOtp: Boolean(signer.requireEmailOtp),
      deliveryIssue,
      lastActivityKind: activity.kind,
      lastActivityAtIso: activity.atIso,
      lastActivityIct: activity.ictText,
      canCopyLink,
    };
  });

  return {
    eligible: eligible && rows.length > 0,
    confidentialSharingReminder,
    validity,
    rows,
    totalActionable: rows.length,
    signedCount,
    viewedCount,
    waitingCount,
    nextInOrderCount,
    ccCount,
  };
}

function statusSummaryLabel(status: SignerHealthStatus, locale: DeliveryHealthLocale): string {
  if (locale === 'en') {
    if (status === 'signed') return 'Signed';
    if (status === 'viewed') return 'Viewed';
    if (status === 'next_in_order') return 'Next in order';
    if (status === 'declined') return 'Declined';
    if (status === 'expired') return 'Expired';
    if (status === 'voided') return 'Voided';
    return 'Waiting';
  }
  if (status === 'signed') return 'Đã ký';
  if (status === 'viewed') return 'Đã xem';
  if (status === 'next_in_order') return 'Đến lượt ký';
  if (status === 'declined') return 'Từ chối';
  if (status === 'expired') return 'Hết hạn';
  if (status === 'voided') return 'Đã hủy';
  return 'Đang chờ';
}

function channelSummaryLabel(channel: SignerDeliveryChannel, locale: DeliveryHealthLocale): string {
  if (locale === 'en') {
    if (channel === 'email') return 'Email';
    if (channel === 'in_person') return 'In-Person';
    return 'Zalo/Link';
  }
  if (channel === 'email') return 'Email';
  if (channel === 'in_person') return 'Ký trực tiếp';
  return 'Zalo/Liên kết';
}

/**
 * Builds a deterministic, link-free status summary suitable for 1-click copy.
 * Blocked for confidential source kinds (hr_contract, meeting_minutes) and never includes signing URLs, tokens, or OTPs.
 */
export function buildSafeDeliveryStatusSummary(input: {
  envelopeTitle: string;
  model: SignerDeliveryHealthModel;
  locale: DeliveryHealthLocale;
}): SafeDeliveryStatusSummaryResult {
  const { model, locale } = input;
  if (!model.eligible || model.confidentialSharingReminder) {
    return { allowed: false, text: '' };
  }

  const cleanTitle = sanitizeLine(input.envelopeTitle) || (locale === 'en' ? 'Signing document' : 'Hồ sơ ký kết');
  const lines: string[] = [];

  if (locale === 'en') {
    lines.push(`Signing status: "${cleanTitle}" (${model.signedCount}/${model.totalActionable} signed)`);
    for (const row of model.rows) {
      const cleanName = sanitizeLine(row.name) || 'Signer';
      const channel = channelSummaryLabel(row.channel, locale);
      const pill = statusSummaryLabel(row.statusPill, locale);
      const activityPart = row.lastActivityIct ? `, last activity ${row.lastActivityIct}` : '';
      lines.push(`- ${cleanName} (${channel}): ${pill}${activityPart}`);
    }
    if (model.validity.expiresAtIct) {
      lines.push(`Expires: ${model.validity.expiresAtIct}`);
    }
  } else {
    lines.push(`Tiến độ ký: "${cleanTitle}" (${model.signedCount}/${model.totalActionable} đã ký)`);
    for (const row of model.rows) {
      const cleanName = sanitizeLine(row.name) || 'Người ký';
      const channel = channelSummaryLabel(row.channel, locale);
      const pill = statusSummaryLabel(row.statusPill, locale);
      const activityPart = row.lastActivityIct ? `, gần nhất ${row.lastActivityIct}` : '';
      lines.push(`- ${cleanName} (${channel}): ${pill}${activityPart}`);
    }
    if (model.validity.expiresAtIct) {
      lines.push(`Hạn ký: ${model.validity.expiresAtIct}`);
    }
  }

  return {
    allowed: true,
    text: lines.join('\n'),
  };
}
