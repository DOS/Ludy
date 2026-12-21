// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Client Portal omnichannel notifications, approval-reminder queue,
// Manual Zalo deep-links, structured ZNS preview, and org/cache-epoch staleness guards (#11178).
import type { QueryClient } from '@tanstack/react-query';
import {
  PORTAL_NOTIFICATION_BODY_MAX,
  PORTAL_NOTIFICATION_SUBJECT_MAX,
  PORTAL_ZNS_TEMPLATE_ID_RE,
  normalizeVietnamZnsPhone,
  type PortalMessagingSettings,
  type PortalNotificationChannelContract,
  type PortalNotificationRecipient,
  type PortalNotificationStatusContract,
  type PortalNotificationTargetKindContract,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  capturePortalOrgEpochContext,
  isSamePortalOrgEpochContext,
  type PortalOrgEpochContext,
} from './project-portal-admin.ts';

export const PORTAL_NOTIFICATION_CHANNELS_ORDER: readonly PortalNotificationChannelContract[] = [
  'email',
  'zns',
  'zalo_manual',
];

export type PortalZnsReadinessReason =
  | 'zns_off'
  | 'template_missing'
  | 'no_party'
  | 'invalid_phone'
  | 'consent_revoked'
  | 'consent_missing';

export interface PortalZnsReadiness {
  ready: boolean;
  reason: PortalZnsReadinessReason | null;
}

export type PortalNotificationErrorHintKey =
  | 'mailSuppressed'
  | 'skippedBeforeSend'
  | 'znsNotConfigured'
  | 'zaloCredentialError'
  | 'staleQueued'
  | 'staleUnclaimed'
  | 'znsError';

export interface PortalNotificationMutationContext extends PortalOrgEpochContext {
  selectionKey: string;
}

const VND_DECIMAL_INPUT_RE = /^\d{1,12}(\.\d{1,4})?$/;
const ZNS_PREVIEW_PARAM_MAX = 120;

export function capturePortalNotificationContext(
  qc: QueryClient,
  selectionKey: string,
): PortalNotificationMutationContext {
  return {
    ...capturePortalOrgEpochContext(qc),
    selectionKey,
  };
}

export function isPortalNotificationContextCurrent(
  qc: QueryClient,
  ctx: PortalNotificationMutationContext | undefined,
  mounted: boolean,
  currentSelectionKey: string,
): boolean {
  if (!mounted) return false;
  if (!ctx) return true;
  return (
    isSamePortalOrgEpochContext(qc, ctx) &&
    ctx.selectionKey === currentSelectionKey
  );
}

/**
 * Builds a safe https://zalo.me/<0xxxxxxxxx> deep-link for a valid Vietnam mobile number.
 * Returns null for empty, invalid, or non-Vietnam numbers (never emits arbitrary URLs).
 */
export function buildZaloMeDeepLink(rawPhone: string | null | undefined): string | null {
  const normalized = normalizeVietnamZnsPhone(rawPhone);
  if (!normalized) return null;
  const localZeroPhone = `0${normalized.slice(2)}`;
  return `https://zalo.me/${localZeroPhone}`;
}

/**
 * Validates an optional client-side portal URL pasted by the user for clipboard sharing.
 * Accepts only http: or https: URLs; never persisted to the server (ADR-0062).
 */
export function sanitizeOptionalPortalUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Formats clipboard message text for 1-click Copy & Open Zalo.
 * Optional client-side portal URL is appended ONLY in the browser clipboard string and never persisted.
 */
export function formatManualZaloClipboardText(input: {
  subject?: string | null | undefined;
  bodyText: string;
  optionalPortalUrl?: string | null | undefined;
}): string {
  const cleanSubject = input.subject?.trim() ?? '';
  const cleanBody = input.bodyText.trim();
  const safeUrl = sanitizeOptionalPortalUrl(input.optionalPortalUrl);
  const parts: string[] = [];
  if (cleanSubject) parts.push(cleanSubject);
  if (cleanBody) parts.push(cleanBody);
  if (safeUrl) parts.push(safeUrl);
  return parts.join('\n\n');
}

export function portalNotificationStatusBadgeVariant(
  status: PortalNotificationStatusContract,
): 'warning' | 'brand' | 'success' | 'destructive' | 'secondary' | 'outline' {
  switch (status) {
    case 'pending_approval':
    case 'unknown':
      return 'warning';
    case 'queued':
    case 'claimed':
      return 'brand';
    case 'sent':
      return 'success';
    case 'failed':
      return 'destructive';
    case 'suppressed':
      return 'secondary';
    case 'dismissed':
      return 'outline';
  }
}

export function portalNotificationErrorHintKey(
  errorCode: string | null | undefined,
): PortalNotificationErrorHintKey | null {
  if (!errorCode) return null;
  switch (errorCode) {
    case 'MAIL_SUPPRESSED':
      return 'mailSuppressed';
    case 'SKIPPED_BEFORE_SEND':
      return 'skippedBeforeSend';
    case 'ZALO_ZNS_NOT_CONFIGURED':
      return 'znsNotConfigured';
    case 'ZALO_CREDENTIAL_ERROR':
      return 'zaloCredentialError';
    case 'STALE_QUEUED':
      return 'staleQueued';
    case 'STALE_UNCLAIMED':
      return 'staleUnclaimed';
    case 'ZALO_ZNS_ERROR':
      return 'znsError';
    default:
      return null;
  }
}

export function templateIdForPortalTargetKind(
  settings: PortalMessagingSettings | null | undefined,
  targetKind: PortalNotificationTargetKindContract,
): string | null {
  if (!settings) return null;
  switch (targetKind) {
    case 'deliverable_approval':
      return settings.znsDeliverableTemplateId;
    case 'change_order':
      return settings.znsChangeOrderTemplateId;
    case 'doc_request':
      return settings.znsDocRequestTemplateId;
    case 'milestone_payment':
      return settings.znsPaymentTemplateId;
    case 'portal_update':
      return settings.znsUpdateTemplateId;
  }
}

export function resolvePortalZnsReadiness(args: {
  znsEnabled: boolean;
  canManageSettings: boolean;
  templateId: string | null;
  recipient: PortalNotificationRecipient | null | undefined;
}): PortalZnsReadiness {
  if (!args.znsEnabled) {
    return { ready: false, reason: 'zns_off' };
  }
  if (args.canManageSettings && !args.templateId) {
    return { ready: false, reason: 'template_missing' };
  }
  if (!args.recipient || !args.recipient.partyId) {
    return { ready: false, reason: 'no_party' };
  }
  const consent = args.recipient.znsConsent;
  if (!consent || !consent.validPhone) {
    return { ready: false, reason: 'invalid_phone' };
  }
  if (consent.revoked) {
    return { ready: false, reason: 'consent_revoked' };
  }
  if (!consent.proven) {
    return { ready: false, reason: 'consent_missing' };
  }
  return { ready: true, reason: null };
}

/**
 * Computes monthly ZNS spend percentage (0..100) using decimal.js arithmetic (never JS float money math).
 */
export function computeZnsSpendPercent(usedVnd: string, capVnd: string): number {
  try {
    const cap = money(capVnd);
    if (!cap.gt(0)) return 0;
    const used = money(usedVnd);
    if (used.lte(0)) return 0;
    const pct = used.div(cap).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
    return Math.max(0, Math.min(100, pct));
  } catch {
    return 0;
  }
}

export function isValidVndDecimalInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!VND_DECIMAL_INPUT_RE.test(trimmed)) return false;
  try {
    return money(trimmed).gte(0);
  } catch {
    return false;
  }
}

export function isValidZnsTemplateIdInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return PORTAL_ZNS_TEMPLATE_ID_RE.test(trimmed);
}

function clampZnsPreviewParam(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= ZNS_PREVIEW_PARAM_MAX) return cleaned || '-';
  return `${cleaned.slice(0, ZNS_PREVIEW_PARAM_MAX - 1)}...`;
}

export interface StructuredZnsPreviewField {
  key: 'org_name' | 'project_name' | 'portal_label' | 'item_title' | 'target_kind';
  value: string;
}

const REMINDER_SUBJECT_PREFIXES = [
  'Mời duyệt hạng mục:',
  'Mời xác nhận phụ lục thay đổi:',
  'Nhắc bổ sung tài liệu:',
  'Thông báo thanh toán cột mốc:',
  'Cập nhật tiến độ dự án:',
  'Approval requested:',
  'Change order confirmation:',
  'Document upload reminder:',
  'Milestone payment notice:',
  'Project progress update:',
] as const;

/**
 * Extracts the canonical item title from a server-staged reminder subject ("<prefix>: <itemTitle> (<projectName>)")
 * when the underlying entity (change order, doc request, milestone) is not in the portal link's task/update list.
 */
export function extractPortalReminderItemTitle(
  subject: string | null | undefined,
  projectName: string,
): string | null {
  const trimmed = subject?.trim() ?? '';
  if (!trimmed) return null;
  let body = trimmed;
  for (const prefix of REMINDER_SUBJECT_PREFIXES) {
    if (body.startsWith(prefix)) {
      body = body.slice(prefix.length).trim();
      break;
    }
  }
  const suffix = `(${projectName.trim()})`;
  if (projectName.trim() && body.endsWith(suffix)) {
    body = body.slice(0, body.length - suffix.length).trim();
  }
  return body || null;
}

/**
 * Mirrors server-owned ZNS template parameters (buildPortalZnsParams in modules/projects/src/portal-notifications.ts).
 * Read-only preview so users see exact structured fields sent to Zalo ZNS (never free-form AI text).
 */
export function buildStructuredZnsPreviewParams(input: {
  orgName?: string | null | undefined;
  projectName: string;
  portalLabel: string;
  itemTitle: string;
  targetKind: PortalNotificationTargetKindContract;
}): readonly StructuredZnsPreviewField[] {
  return [
    { key: 'org_name', value: clampZnsPreviewParam(input.orgName?.trim() || 'Ludy') },
    { key: 'project_name', value: clampZnsPreviewParam(input.projectName) },
    { key: 'portal_label', value: clampZnsPreviewParam(input.portalLabel) },
    { key: 'item_title', value: clampZnsPreviewParam(input.itemTitle) },
    { key: 'target_kind', value: input.targetKind },
  ];
}

/**
 * Deterministic fallback subject and body for zero-setup Email and Manual Zalo (works 100% with AI off).
 */
export function defaultPortalNotificationDraft(input: {
  targetKind: PortalNotificationTargetKindContract;
  projectName: string;
  portalLabel: string;
  itemTitle: string;
  locale: 'vi' | 'en';
}): { subject: string; bodyText: string } {
  const safeTitle = input.itemTitle.trim() || input.portalLabel;
  const safeProject = input.projectName.trim() || input.portalLabel;
  if (input.locale === 'en') {
    const prefix =
      input.targetKind === 'deliverable_approval'
        ? 'Approval requested'
        : input.targetKind === 'change_order'
          ? 'Change order confirmation'
          : input.targetKind === 'doc_request'
            ? 'Document upload reminder'
            : input.targetKind === 'milestone_payment'
              ? 'Milestone payment notice'
              : 'Project progress update';
    const action =
      input.targetKind === 'deliverable_approval'
        ? `Deliverable "${safeTitle}" is waiting for your review and sign-off on the client portal.`
        : input.targetKind === 'change_order'
          ? `Change order "${safeTitle}" is waiting for your review and approval on the client portal.`
          : input.targetKind === 'doc_request'
            ? `Document request "${safeTitle}" needs your upload on the client portal to keep the project on schedule.`
            : input.targetKind === 'milestone_payment'
              ? `Milestone "${safeTitle}" is ready for payment. Please check the details on the client portal.`
              : `A new update "${safeTitle}" has been published on the client portal.`;
    return {
      subject: `${prefix}: ${safeTitle} (${safeProject})`.slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX),
      bodyText: `${action}\n\nProject: ${safeProject}\nClient portal: ${input.portalLabel}`.slice(
        0,
        PORTAL_NOTIFICATION_BODY_MAX,
      ),
    };
  }

  const prefix =
    input.targetKind === 'deliverable_approval'
      ? 'Mời duyệt hạng mục'
      : input.targetKind === 'change_order'
        ? 'Mời xác nhận phụ lục thay đổi'
        : input.targetKind === 'doc_request'
          ? 'Nhắc bổ sung tài liệu'
          : input.targetKind === 'milestone_payment'
            ? 'Thông báo thanh toán cột mốc'
            : 'Cập nhật tiến độ dự án';
  const action =
    input.targetKind === 'deliverable_approval'
      ? `Hạng mục "${safeTitle}" đang chờ Quý khách xem và xác nhận trên cổng khách hàng.`
      : input.targetKind === 'change_order'
        ? `Phụ lục thay đổi "${safeTitle}" đang chờ Quý khách xem và phê duyệt trên cổng khách hàng.`
        : input.targetKind === 'doc_request'
          ? `Yêu cầu tài liệu "${safeTitle}" cần Quý khách tải lên trên cổng khách hàng để dự án tiếp tục đúng tiến độ.`
          : input.targetKind === 'milestone_payment'
            ? `Cột mốc "${safeTitle}" đã đến hạn thanh toán. Vui lòng xem chi tiết trên cổng khách hàng.`
            : `Dự án vừa có cập nhật mới "${safeTitle}" trên cổng khách hàng.`;
  return {
    subject: `${prefix}: ${safeTitle} (${safeProject})`.slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX),
    bodyText: `${action}\n\nDự án: ${safeProject}\nCổng khách hàng: ${input.portalLabel}`.slice(
      0,
      PORTAL_NOTIFICATION_BODY_MAX,
    ),
  };
}
