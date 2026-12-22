// SPDX-License-Identifier: AGPL-3.0-only
// Client Portal omnichannel notifications, approval-reminder queue, and opt-in BYO Zalo ZNS engine (#11180).
// - Zero-setup default ($0 self-host parity): Email + Manual Zalo share work immediately; BYO Zalo ZNS is off by default.
// - Owner + fresh MFA step-up required to enable ZNS, change Zalo OA connection/templates, or raise unit cost / monthly cap.
// - Proven PDPL consent required for ZNS (portal_zns_consent OR CRM proven consent, fail-closed on revocation in either ledger).
// - Atomic monthly VND spend cap (decimal.js + NUMERIC(20,4)) under org advisory lock + 24h recipient cooldown (max 3/project/recipient).
// - Overdue approval/payment/doc sweep ONLY stages pending_approval rows and internal notifyMembers; never auto-sends externally.
// - Never persists raw portal capability tokens (ADR-0062) or raw phone numbers/emails in ludy_projects.portal_notification.
import { sql } from 'kysely';
import { z } from 'zod';
import type {
  PortalNotificationChannel,
  PortalNotificationConsentSource,
  PortalNotificationSource,
  PortalNotificationStatus,
  PortalNotificationTargetKind,
} from '@ludy/db';
import {
  createMailMessage,
  kernelManifest,
  mailAddressHash,
  mailAddressHashes,
  notifyMembers,
  resolvePartyZnsConsents,
  znsPhoneHashInput,
} from '@ludy/kernel';
import {
  PORTAL_NOTIFICATION_BODY_MAX,
  PORTAL_NOTIFICATION_COOLDOWN_HOURS,
  PORTAL_NOTIFICATION_COOLDOWN_LIMIT,
  PORTAL_NOTIFICATION_LIST_LIMIT_MAX,
  PORTAL_NOTIFICATION_MAIL_SOURCE,
  PORTAL_NOTIFICATION_MAIL_TEMPLATE,
  PORTAL_NOTIFICATION_SUBJECT_MAX,
  PORTAL_ZNS_CONSENT_VERSION,
  PORTAL_ZNS_STALE_MINUTES,
  normalizeVietnamZnsPhone,
  tableWrite,
  vietnamToday,
  zPortalMessagingSettingsGetInput,
  zPortalMessagingSettingsSetInput,
  zPortalNotificationApproveSendInput,
  zPortalNotificationCreateAndSendInput,
  zPortalNotificationDismissInput,
  zPortalNotificationListInput,
  zPortalNotificationRecipientsInput,
  zPortalNotificationScanDueInput,
  zPortalNotificationZnsClaimInput,
  zPortalNotificationZnsReadInput,
  zPortalNotificationZnsSettleInput,
  zPortalNotificationZnsStaleSettleInput,
  zPortalZnsConsentConfirmInput,
  zPortalZnsConsentRevokeInput,
  type PortalMessagingSettings,
  type PortalMessagingSettingsGetResult,
  type PortalMessagingSettingsSetResult,
  type PortalMonthlyZnsSummary,
  type PortalNotificationDismissResult,
  type PortalNotificationItem,
  type PortalNotificationListResult,
  type PortalNotificationRecipient,
  type PortalNotificationRecipientsResult,
  type PortalNotificationScanDueResult,
  type PortalNotificationSendResult,
  type PortalNotificationZnsClaimResult,
  type PortalNotificationZnsReadResult,
  type PortalNotificationZnsSettleResult,
  type PortalNotificationZnsStaleSettleResult,
  type PortalZnsConsentBadge,
  type PortalZnsConsentResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { projectsManifest } from './manifest.ts';
import {
  MANAGERS,
  READERS,
  WRITERS,
  assertNotArchived,
  canManageProject,
  loadProject,
  type ProjectRow,
  type Trx,
} from './shared.ts';

export const PROJECTS_PORTAL_ZNS_QUEUED_EVENT = 'projects.portal.zns_queued' as const;
export const PORTAL_REMINDER_NOTIFICATION_KIND = 'projects.portal_reminder_pending' as const;

const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const SCAN_DUE_MAX_ITEMS_PER_ORG = 200;
const TABLES = projectsManifest.tables;

const SETTINGS_WRITE = tableWrite(TABLES, 'ludy_projects', 'portal_messaging_settings', [
  'org_id',
  'zns_enabled',
  'zns_channel_connection_id',
  'zns_deliverable_template_id',
  'zns_change_order_template_id',
  'zns_doc_request_template_id',
  'zns_payment_template_id',
  'zns_update_template_id',
  'zns_unit_cost_vnd',
  'zns_monthly_cap_vnd',
  'reminder_sweep_enabled',
  'reminder_stale_days',
  'updated_by',
  'created_at',
  'updated_at',
]);

const CONSENT_WRITE = tableWrite(TABLES, 'ludy_projects', 'portal_zns_consent', [
  'org_id',
  'party_id',
  'phone_hash',
  'phone_last3',
  'consent_version',
  'confirmed_by',
  'confirmed_at',
  'revoked_by',
  'revoked_at',
  'created_at',
  'updated_at',
]);

const NOTIFICATION_INSERT_WRITE = tableWrite(TABLES, 'ludy_projects', 'portal_notification', [
  'org_id',
  'project_id',
  'portal_link_id',
  'party_id',
  'target_kind',
  'target_id',
  'reminder_key',
  'channel',
  'status',
  'source',
  'recipient_hash',
  'recipient_masked',
  'subject',
  'body_text',
  'zns_channel_connection_id',
  'zns_template_id',
  'zns_params_json',
  'month_key',
  'cost_vnd',
  'mail_message_id',
  'provider_msg_id',
  'error_code',
  'pdpl_consent_source',
  'tainted',
  'created_by',
  'approved_by',
  'approved_at',
  'claimed_at',
  'settled_at',
  'created_at',
  'updated_at',
]);

const NOTIFICATION_UPDATE_WRITE = tableWrite(TABLES, 'ludy_projects', 'portal_notification', [
  'party_id',
  'channel',
  'status',
  'recipient_hash',
  'recipient_masked',
  'subject',
  'body_text',
  'zns_channel_connection_id',
  'zns_template_id',
  'zns_params_json',
  'month_key',
  'cost_vnd',
  'mail_message_id',
  'provider_msg_id',
  'error_code',
  'pdpl_consent_source',
  'tainted',
  'approved_by',
  'approved_at',
  'claimed_at',
  'settled_at',
  'updated_at',
]);

const MAIL_MESSAGE_WRITE = tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
  'org_id',
  'id',
  'stream',
  'source',
  'source_id',
  'template_key',
  'to_address',
  'to_hash',
  'subject',
  'payload',
  'message_id_header',
  'status',
  'error_code',
  'created_by',
  'created_at',
  'updated_at',
]);

const NOTIFICATION_KERNEL_WRITE = tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
  'org_id',
  'id',
  'user_id',
  'kind',
  'dedupe_key',
  'event_id',
  'subject_type',
  'subject_id',
  'detail',
  'created_at',
]);

export function portalNotificationMonthKey(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? now.toISOString().slice(0, 4);
  const month = parts.find((p) => p.type === 'month')?.value ?? now.toISOString().slice(5, 7);
  return `${year}-${month}`;
}

function formatVnd4(raw: string | number | null | undefined): string {
  return money(raw ?? '0').toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function clampZnsParam(raw: string, maxLen = 120): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned || '-';
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function maskEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  return `${local[0]}***@${domain}`;
}

function maskPhone(normalizedPhone: string): string {
  return `***${normalizedPhone.slice(-3)}`;
}

function assertHumanUser(
  ctx: Pick<CommandContext | QueryContext, 'actor'>,
): asserts ctx is { actor: Extract<CommandContext['actor'], { type: 'user' }> } {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên con người mới thực hiện được thao tác thông báo cổng khách hàng');
  }
}

function assertSystem(ctx: Pick<CommandContext | QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can run this action');
  }
}

function assertCanWritePortalNotification(
  ctx: Pick<CommandContext, 'actor' | 'role'>,
  project: Pick<ProjectRow, 'owner_user_id'>,
): string {
  assertHumanUser(ctx);
  if (!canManageProject(ctx.role, ctx.actor.userId, project.owner_user_id)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu tổ chức, quản trị viên hoặc chủ dự án mới gửi hoặc duyệt thông báo cổng khách hàng',
    );
  }
  return ctx.actor.userId;
}

interface PortalZnsConsentResolved {
  badge: PortalZnsConsentBadge;
  normalizedPhone: string | null;
  phoneHash: string | null;
}

async function resolvePortalZnsConsents(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  parties: ReadonlyArray<{ id: string; phone: string | null; erased_at: Date | string | null }>,
): Promise<Map<string, PortalZnsConsentResolved>> {
  const out = new Map<string, PortalZnsConsentResolved>();
  if (parties.length === 0) return out;

  const partyIds = [...new Set(parties.map((p) => p.id))];
  const [crmMap, portalRows] = await Promise.all([
    resolvePartyZnsConsents(ctx, parties),
    ctx.trx
      .selectFrom('ludy_projects.portal_zns_consent')
      .select(['party_id', 'phone_hash', 'phone_last3', 'consent_version', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'in', partyIds)
      .execute(),
  ]);

  const portalByParty = new Map(portalRows.map((r) => [r.party_id, r]));

  for (const party of parties) {
    const crm = crmMap.get(party.id);
    const portal = portalByParty.get(party.id);
    const portalRevoked = Boolean(portal?.revoked_at !== null && portal?.revoked_at !== undefined);
    const crmRevoked = Boolean(crm?.revoked);

    if (party.erased_at !== null || !crm?.validPhone || !crm.normalizedPhone || !crm.phoneHash) {
      out.set(party.id, {
        badge: {
          proven: false,
          revoked: portalRevoked || crmRevoked,
          validPhone: false,
          phoneLast3: null,
          consentSource: null,
          consentVersion: portal?.consent_version ?? null,
        },
        normalizedPhone: null,
        phoneHash: null,
      });
      continue;
    }

    // Fail-closed: explicit revocation in either portal_zns_consent or CRM consent blocks ZNS.
    if (portalRevoked || crmRevoked) {
      out.set(party.id, {
        badge: {
          proven: false,
          revoked: true,
          validPhone: true,
          phoneLast3: crm.phoneLast3,
          consentSource: null,
          consentVersion: portal?.consent_version ?? null,
        },
        normalizedPhone: crm.normalizedPhone,
        phoneHash: crm.phoneHash,
      });
      continue;
    }

    if (portal && portal.revoked_at === null && portal.phone_hash === crm.phoneHash) {
      out.set(party.id, {
        badge: {
          proven: true,
          revoked: false,
          validPhone: true,
          phoneLast3: crm.phoneLast3,
          consentSource: 'portal_manual',
          consentVersion: portal.consent_version,
        },
        normalizedPhone: crm.normalizedPhone,
        phoneHash: crm.phoneHash,
      });
      continue;
    }

    if (crm.proven && crm.consentSource) {
      const source: PortalNotificationConsentSource =
        crm.consentSource === 'zalo_share_info' ? 'zalo_share_info' : 'crm_manual';
      out.set(party.id, {
        badge: {
          proven: true,
          revoked: false,
          validPhone: true,
          phoneLast3: crm.phoneLast3,
          consentSource: source,
          consentVersion: null,
        },
        normalizedPhone: crm.normalizedPhone,
        phoneHash: crm.phoneHash,
      });
      continue;
    }

    out.set(party.id, {
      badge: {
        proven: false,
        revoked: false,
        validPhone: true,
        phoneLast3: crm.phoneLast3,
        consentSource: null,
        consentVersion: portal?.consent_version ?? null,
      },
      normalizedPhone: crm.normalizedPhone,
      phoneHash: crm.phoneHash,
    });
  }

  return out;
}

function templateIdForTargetKind(
  settings: {
    zns_deliverable_template_id: string | null;
    zns_change_order_template_id: string | null;
    zns_doc_request_template_id: string | null;
    zns_payment_template_id: string | null;
    zns_update_template_id: string | null;
  },
  targetKind: PortalNotificationTargetKind,
): string | null {
  switch (targetKind) {
    case 'deliverable_approval':
      return settings.zns_deliverable_template_id;
    case 'change_order':
      return settings.zns_change_order_template_id;
    case 'doc_request':
      return settings.zns_doc_request_template_id;
    case 'milestone_payment':
      return settings.zns_payment_template_id;
    case 'portal_update':
      return settings.zns_update_template_id;
  }
}

function defaultSubjectForTarget(
  targetKind: PortalNotificationTargetKind,
  projectName: string,
  itemTitle: string,
  locale: 'vi' | 'en' = 'vi',
): string {
  if (locale === 'en') {
    const prefix =
      targetKind === 'deliverable_approval'
        ? 'Approval requested'
        : targetKind === 'change_order'
          ? 'Change order confirmation'
          : targetKind === 'doc_request'
            ? 'Document upload reminder'
            : targetKind === 'milestone_payment'
              ? 'Milestone payment notice'
              : 'Project progress update';
    return `${prefix}: ${itemTitle} (${projectName})`.slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX);
  }
  const prefix =
    targetKind === 'deliverable_approval'
      ? 'Mời duyệt hạng mục'
      : targetKind === 'change_order'
        ? 'Mời xác nhận phụ lục thay đổi'
        : targetKind === 'doc_request'
          ? 'Nhắc bổ sung tài liệu'
          : targetKind === 'milestone_payment'
            ? 'Thông báo thanh toán cột mốc'
            : 'Cập nhật tiến độ dự án';
  return `${prefix}: ${itemTitle} (${projectName})`.slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX);
}

function defaultBodyForTarget(
  targetKind: PortalNotificationTargetKind,
  projectName: string,
  portalLabel: string,
  itemTitle: string,
  locale: 'vi' | 'en' = 'vi',
): string {
  if (locale === 'en') {
    const action =
      targetKind === 'deliverable_approval'
        ? `Deliverable "${itemTitle}" is waiting for your review and sign-off on the client portal.`
        : targetKind === 'change_order'
          ? `Change order "${itemTitle}" is waiting for your review and approval on the client portal.`
          : targetKind === 'doc_request'
            ? `Document request "${itemTitle}" needs your upload on the client portal to keep the project on schedule.`
            : targetKind === 'milestone_payment'
              ? `Milestone "${itemTitle}" is ready for payment. Please check the details on the client portal.`
              : `A new update "${itemTitle}" has been published on the client portal.`;
    return `${action}\n\nProject: ${projectName}\nClient portal: ${portalLabel}`.slice(0, PORTAL_NOTIFICATION_BODY_MAX);
  }
  const action =
    targetKind === 'deliverable_approval'
      ? `Hạng mục "${itemTitle}" đang chờ Quý khách xem và xác nhận trên cổng khách hàng.`
      : targetKind === 'change_order'
        ? `Phụ lục thay đổi "${itemTitle}" đang chờ Quý khách xem và phê duyệt trên cổng khách hàng.`
        : targetKind === 'doc_request'
          ? `Yêu cầu tài liệu "${itemTitle}" cần Quý khách tải lên trên cổng khách hàng để dự án tiếp tục đúng tiến độ.`
          : targetKind === 'milestone_payment'
            ? `Cột mốc "${itemTitle}" đã đến hạn thanh toán. Vui lòng xem chi tiết trên cổng khách hàng.`
            : `Dự án vừa có cập nhật mới "${itemTitle}" trên cổng khách hàng.`;
  return `${action}\n\nDự án: ${projectName}\nCổng khách hàng: ${portalLabel}`.slice(0, PORTAL_NOTIFICATION_BODY_MAX);
}

function buildPortalZnsParams(input: {
  orgName: string;
  projectName: string;
  portalLabel: string;
  itemTitle: string;
  targetKind: PortalNotificationTargetKind;
}): Record<string, string> {
  return {
    org_name: clampZnsParam(input.orgName, 120),
    project_name: clampZnsParam(input.projectName, 120),
    portal_label: clampZnsParam(input.portalLabel, 120),
    item_title: clampZnsParam(input.itemTitle, 120),
    target_kind: input.targetKind,
  };
}

interface NotificationDbRow {
  id: string;
  project_id: string;
  portal_link_id: string | null;
  party_id: string | null;
  target_kind: string;
  target_id: string;
  reminder_key: string | null;
  channel: string;
  status: string;
  source: string;
  recipient_masked: string;
  subject: string | null;
  body_text: string | null;
  zns_template_id: string | null;
  month_key: string;
  cost_vnd: string;
  mail_message_id: string | null;
  provider_msg_id: string | null;
  error_code: string | null;
  pdpl_consent_source: string | null;
  tainted: boolean;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  claimed_at: Date | string | null;
  settled_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapNotificationRow(row: NotificationDbRow, isManager: boolean): PortalNotificationItem {
  return {
    id: row.id,
    projectId: row.project_id,
    portalLinkId: row.portal_link_id,
    partyId: row.party_id,
    targetKind: row.target_kind as PortalNotificationTargetKind,
    targetId: row.target_id,
    reminderKey: row.reminder_key,
    channel: row.channel as PortalNotificationChannel,
    status: row.status as PortalNotificationStatus,
    source: row.source as PortalNotificationSource,
    recipientMasked: row.recipient_masked,
    subject: row.subject,
    bodyText: row.body_text,
    znsTemplateId: row.zns_template_id,
    monthKey: row.month_key,
    costVnd: isManager ? formatVnd4(row.cost_vnd) : null,
    mailMessageId: row.mail_message_id,
    providerMsgId: row.provider_msg_id,
    errorCode: row.error_code,
    pdplConsentSource: row.pdpl_consent_source as PortalNotificationConsentSource | null,
    tainted: row.tainted,
    createdBy: row.created_by,
    approvedBy: row.approved_by,
    approvedAt: toIso(row.approved_at),
    claimedAt: toIso(row.claimed_at),
    settledAt: toIso(row.settled_at),
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
  };
}

async function readSettingsView(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role'>,
  now: Date,
): Promise<PortalMessagingSettings> {
  const canManage = ctx.role === 'owner' || ctx.role === 'admin';
  const canManageZns = ctx.role === 'owner';
  const monthKey = portalNotificationMonthKey(now);

  const [row, usageResult, connResult] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_projects.portal_messaging_settings')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    canManage
      ? sql<{ spent_vnd: string }>`
          SELECT COALESCE(SUM(cost_vnd), 0)::text AS spent_vnd
          FROM ludy_projects.portal_notification
          WHERE org_id = ${ctx.orgId}::uuid
            AND month_key = ${monthKey}
            AND channel = 'zns'
            AND status IN ('queued', 'claimed', 'sent', 'unknown')
        `.execute(ctx.trx)
      : Promise.resolve({ rows: [] as Array<{ spent_vnd: string }> }),
    canManage
      ? sql<{ id: string; display_name: string | null; external_account_id: string }>`
          SELECT id::text AS id, display_name, external_account_id
          FROM ludy_kernel.channel_connection
          WHERE org_id = ${ctx.orgId}::uuid
            AND provider = 'zalo_oa'
            AND status = 'active'
          ORDER BY connected_at DESC, id ASC
        `.execute(ctx.trx)
      : Promise.resolve({ rows: [] as Array<{ id: string; display_name: string | null; external_account_id: string }> }),
  ]);

  const unitCost = formatVnd4(row?.zns_unit_cost_vnd ?? '0');
  const cap = formatVnd4(row?.zns_monthly_cap_vnd ?? '0');
  const spent = formatVnd4(usageResult.rows[0]?.spent_vnd ?? '0');
  const remainingDec = money(cap).minus(money(spent));
  const remaining = formatVnd4(remainingDec.lt(0) ? '0' : remainingDec.toString());

  return {
    znsEnabled: row?.zns_enabled ?? false,
    znsChannelConnectionId: canManage ? (row?.zns_channel_connection_id ?? null) : null,
    znsDeliverableTemplateId: canManage ? (row?.zns_deliverable_template_id ?? null) : null,
    znsChangeOrderTemplateId: canManage ? (row?.zns_change_order_template_id ?? null) : null,
    znsDocRequestTemplateId: canManage ? (row?.zns_doc_request_template_id ?? null) : null,
    znsPaymentTemplateId: canManage ? (row?.zns_payment_template_id ?? null) : null,
    znsUpdateTemplateId: canManage ? (row?.zns_update_template_id ?? null) : null,
    znsUnitCostVnd: canManage ? unitCost : null,
    znsMonthlyCapVnd: canManage ? cap : null,
    reminderSweepEnabled: row?.reminder_sweep_enabled ?? true,
    reminderStaleDays: row?.reminder_stale_days ?? 3,
    monthKey,
    monthlySpendVnd: canManage ? spent : null,
    monthlyRemainingVnd: canManage ? remaining : null,
    canManage,
    canManageZns,
    zaloConnections: canManage
      ? connResult.rows.map((c) => ({
          id: c.id,
          displayName: c.display_name,
          externalAccountId: c.external_account_id,
        }))
      : [],
    updatedAt: toIso(row?.updated_at ?? null),
  };
}

async function resolveActivePortalLink(
  trx: Trx,
  orgId: string,
  projectId: string,
  portalLinkId: string,
  now: Date,
): Promise<{
  id: string;
  label: string;
  brand_name: string | null;
  allowed_emails: string[] | null;
}> {
  const link = await trx
    .selectFrom('ludy_projects.portal_link')
    .select(['id', 'label', 'brand_name', 'allowed_emails', 'revoked_at', 'expires_at', 'token_hash'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', portalLinkId)
    .executeTakeFirst();
  if (!link) {
    throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
  }
  if (link.revoked_at !== null) {
    throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
  }
  if (new Date(link.expires_at).getTime() <= now.getTime()) {
    throw new DomainError('PORTAL_LINK_EXPIRED', 409, 'Liên kết cổng khách hàng đã hết hạn');
  }
  const { rows: openRows } = await sql<{ ok: number }>`
    SELECT 1 AS ok
    FROM ludy_projects.portal_link_open(${link.token_hash}, NULL::text)
    LIMIT 1
  `.execute(trx);
  if (openRows.length === 0) {
    throw new DomainError(
      'PORTAL_LINK_REVOKED',
      409,
      'Liên kết cổng khách hàng không còn hiệu lực do người tạo không còn quyền truy cập',
    );
  }
  return link;
}

function mapPgZnsCapError(error: unknown): never {
  const pgErr = error as { code?: string; message?: string } | null;
  if (pgErr?.code === 'P0001' && pgErr.message?.includes('PORTAL_ZNS_MONTHLY_CAP_REACHED')) {
    throw new DomainError('PORTAL_ZNS_MONTHLY_CAP_REACHED', 429, 'Đã chạm hạn mức chi tiêu Zalo ZNS trong tháng');
  }
  throw error;
}

const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function taskFromMeetingRef(sourceRef: unknown): boolean {
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  const { type, via } = sourceRef as { type?: unknown; via?: unknown };
  return (typeof type === 'string' && type.startsWith('meetings.')) || (typeof via === 'string' && via.startsWith('meetings.'));
}

async function taskNeedsClientTitle(trx: Trx, orgId: string, sourceRef: unknown): Promise<boolean> {
  if (taskFromMeetingRef(sourceRef)) return true;
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  const { type, id } = sourceRef as { type?: unknown; id?: unknown };
  if (type !== 'projects.roadmap_item' || typeof id !== 'string' || !UUID_TEXT_RE.test(id)) return false;
  const signal = await trx
    .selectFrom('ludy_projects.roadmap_signal')
    .select('id')
    .where('org_id', '=', orgId)
    .where('roadmap_item_id', '=', id)
    .where('source_type', '=', 'meetings.meeting')
    .limit(1)
    .executeTakeFirst();
  return signal !== undefined;
}

async function resolveTargetTitle(
  trx: Trx,
  orgId: string,
  projectId: string,
  portalLinkId: string,
  targetKind: PortalNotificationTargetKind,
  targetId: string,
  opts: { requirePending?: boolean } = {},
): Promise<string> {
  if (targetKind === 'deliverable_approval') {
    const { rows } = await sql<{
      client_title: string | null;
      task_title: string;
      source_ref: unknown;
      approval_required: boolean;
      resolved_for_reminder: boolean;
    }>`
      SELECT
        pt.client_title,
        t.title AS task_title,
        t.source_ref,
        pt.approval_required,
        COALESCE((
          SELECT (
            pf.verdict = 'approved'
            OR (pf.verdict = 'changes_requested' AND pf.resolution_status <> 'resolved')
          )
          FROM ludy_projects.portal_feedback pf
          WHERE pf.org_id = pt.org_id
            AND pf.portal_task_id = pt.id
            AND pf.verdict IN ('approved', 'changes_requested')
          ORDER BY pf.created_at DESC, pf.id DESC
          LIMIT 1
        ), false) AS resolved_for_reminder
      FROM ludy_projects.portal_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id AND t.id = pt.task_id
      WHERE pt.org_id = ${orgId}::uuid
        AND pt.project_id = ${projectId}::uuid
        AND pt.portal_link_id = ${portalLinkId}::uuid
        AND pt.id = ${targetId}::uuid
      LIMIT 1
    `.execute(trx);
    const row = rows[0];
    if (!row) {
      throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy hạng mục cổng khách hàng');
    }
    const cleanClientTitle = row.client_title?.trim() ?? '';
    if (!cleanClientTitle && (await taskNeedsClientTitle(trx, orgId, row.source_ref))) {
      throw new DomainError(
        'PORTAL_CLIENT_TITLE_REQUIRED',
        422,
        'Hạng mục có nguồn từ cuộc họp cần đặt tiêu đề hiển thị cho khách hàng trước khi gửi thông báo',
      );
    }
    if (opts.requirePending && (!row.approval_required || row.resolved_for_reminder)) {
      throw new DomainError(
        'PORTAL_REMINDER_ALREADY_RESOLVED',
        409,
        !row.approval_required
          ? 'Hạng mục này không còn yêu cầu khách hàng duyệt nên không cần gửi lời nhắc nữa'
          : 'Hạng mục này đã có phản hồi hoặc đã được khách hàng duyệt nên không cần gửi lời nhắc nữa',
      );
    }
    return cleanClientTitle || row.task_title;
  }
  if (targetKind === 'change_order') {
    const row = await trx
      .selectFrom('ludy_projects.project_change_order')
      .select(['title', 'status', 'portal_link_id'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!row || (row.portal_link_id !== null && row.portal_link_id !== portalLinkId)) {
      throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy phụ lục thay đổi');
    }
    if (opts.requirePending && row.status !== 'sent') {
      throw new DomainError(
        'PORTAL_REMINDER_ALREADY_RESOLVED',
        409,
        'Phụ lục thay đổi này không còn ở trạng thái chờ khách hàng phản hồi',
      );
    }
    return row.title;
  }
  if (targetKind === 'doc_request') {
    const row = await trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(['title', 'status'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('portal_link_id', '=', portalLinkId)
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy yêu cầu tài liệu');
    }
    if (opts.requirePending && row.status !== 'requested' && row.status !== 'reupload_requested') {
      throw new DomainError(
        'PORTAL_REMINDER_ALREADY_RESOLVED',
        409,
        'Yêu cầu tài liệu này đã được khách hàng hoàn tất nên không cần gửi lời nhắc nữa',
      );
    }
    return row.title;
  }
  if (targetKind === 'milestone_payment') {
    const row = await trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['name', 'billing_status', 'billed_amount', 'billable_amount', 'collected_amount'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy cột mốc thanh toán');
    }
    if (opts.requirePending) {
      const billed = money(row.billed_amount ?? row.billable_amount ?? '0');
      const collected = money(row.collected_amount ?? '0');
      const stillDue =
        (row.billing_status === 'invoiced' || row.billing_status === 'partially_collected') &&
        billed.minus(collected).gt(0);
      if (!stillDue) {
        throw new DomainError(
          'PORTAL_REMINDER_ALREADY_RESOLVED',
          409,
          'Cột mốc này đã được thanh toán hoặc không còn công nợ đến hạn',
        );
      }
    }
    return row.name;
  }
  const row = await trx
    .selectFrom('ludy_projects.portal_update')
    .select(['title', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('portal_link_id', '=', portalLinkId)
    .where('id', '=', targetId)
    .executeTakeFirst();
  if (!row || row.status !== 'published') {
    throw new DomainError('PORTAL_TARGET_NOT_FOUND', 404, 'Không tìm thấy cập nhật cổng khách hàng đã xuất bản');
  }
  return row.title;
}

async function assertRecipientCooldown(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  projectId: string,
  recipientHash: string,
): Promise<void> {
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`ludy_projects.portal_notify_cooldown:${ctx.orgId}:${projectId}:${recipientHash}`}, 0)
    )
  `.execute(ctx.trx);

  const { rows } = await sql<{ n: number }>`
    SELECT COUNT(*)::int AS n
    FROM ludy_projects.portal_notification pn
    LEFT JOIN ludy_kernel.mail_message mm
      ON mm.org_id = pn.org_id
     AND mm.id = pn.mail_message_id
    WHERE pn.org_id = ${ctx.orgId}::uuid
      AND pn.project_id = ${projectId}::uuid
      AND pn.recipient_hash = ${recipientHash}
      AND (
        CASE
          WHEN pn.channel = 'email' AND mm.status IS NOT NULL THEN
            CASE mm.status
              WHEN 'queued' THEN 'queued'
              WHEN 'sending' THEN 'claimed'
              WHEN 'sent' THEN 'sent'
              WHEN 'delivered' THEN 'sent'
              WHEN 'suppressed' THEN 'suppressed'
              WHEN 'ambiguous' THEN 'unknown'
              ELSE 'failed'
            END
          ELSE pn.status
        END
      ) IN ('queued', 'claimed', 'sent', 'unknown')
      AND COALESCE(pn.approved_at, pn.created_at) > ${ctx.now}::timestamptz - (${PORTAL_NOTIFICATION_COOLDOWN_HOURS}::text || ' hours')::interval
  `.execute(ctx.trx);

  if ((rows[0]?.n ?? 0) >= PORTAL_NOTIFICATION_COOLDOWN_LIMIT) {
    throw new DomainError(
      'PORTAL_NOTIFICATION_COOLDOWN',
      429,
      `Đã gửi tối đa ${PORTAL_NOTIFICATION_COOLDOWN_LIMIT} thông báo cổng khách hàng cho người nhận này trong ${PORTAL_NOTIFICATION_COOLDOWN_HOURS} giờ qua`,
    );
  }
}

interface PreparedChannelDispatch {
  partyId: string | null;
  recipientHash: string;
  recipientMasked: string;
  subject: string | null;
  bodyText: string;
  znsChannelConnectionId: string | null;
  znsTemplateId: string | null;
  znsParamsJson: Record<string, string> | null;
  costVnd: string;
  status: PortalNotificationStatus;
  mailMessageId: string | null;
  errorCode: string | null;
  pdplConsentSource: PortalNotificationConsentSource | null;
  tainted: boolean;
  settledAt: Date | null;
  queuedZns: boolean;
  suppressed: boolean;
}

async function prepareChannelDispatch(
  ctx: CommandContext,
  params: {
    project: Pick<ProjectRow, 'id' | 'name' | 'client_party_id'>;
    portalLink: { id: string; label: string; brand_name: string | null; allowed_emails: string[] | null };
    targetKind: PortalNotificationTargetKind;
    targetId: string;
    itemTitle: string;
    channel: PortalNotificationChannel;
    partyId: string | null;
    recipientEmail: string | undefined;
    recipientHash: string | undefined;
    subject: string | undefined;
    bodyText: string | undefined;
    locale: 'vi' | 'en';
    tainted: boolean;
    monthKey: string;
  },
): Promise<PreparedChannelDispatch> {
  const isOrgAdmin = ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin');
  if (params.partyId && !isOrgAdmin && params.partyId !== params.project.client_party_id) {
    throw new DomainError(
      'PORTAL_RECIPIENT_NOT_ALLOWED',
      422,
      'Chủ dự án chỉ gửi được tới khách hàng gắn với dự án hoặc danh sách email được phép của cổng khách hàng',
    );
  }
  const effectivePartyId = params.partyId ?? params.project.client_party_id ?? null;

  if (params.channel === 'email') {
    const candidateEmails: string[] = [];
    if (params.portalLink.allowed_emails?.length) {
      for (const e of params.portalLink.allowed_emails) {
        const clean = e.trim().toLowerCase();
        if (clean && !candidateEmails.includes(clean)) candidateEmails.push(clean);
      }
    }
    if (effectivePartyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['email', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectivePartyId)
        .executeTakeFirst();
      if (party && party.erased_at === null && party.email) {
        const clean = party.email.trim().toLowerCase();
        if (clean && !candidateEmails.includes(clean)) candidateEmails.push(clean);
      }
    }

    let rawEmail: string | null = params.recipientEmail?.trim().toLowerCase() ?? null;
    if (rawEmail) {
      if (!isOrgAdmin && !candidateEmails.includes(rawEmail)) {
        throw new DomainError(
          'PORTAL_RECIPIENT_NOT_ALLOWED',
          422,
          'Chủ dự án chỉ gửi được tới email khách hàng hoặc danh sách email được phép của cổng khách hàng',
        );
      }
    } else if (params.recipientHash) {
      if (candidateEmails.length > 0) {
        const hashes = await mailAddressHashes(ctx, candidateEmails);
        for (const candidate of candidateEmails) {
          if (hashes.get(candidate) === params.recipientHash) {
            rawEmail = candidate;
            break;
          }
        }
      }
      if (!rawEmail) {
        throw new DomainError(
          'PORTAL_RECIPIENT_MISMATCH',
          409,
          'Địa chỉ email người nhận đã thay đổi so với lúc tạo lời nhắc; vui lòng chọn lại người nhận trước khi gửi',
        );
      }
    } else if (candidateEmails.length > 0) {
      rawEmail = candidateEmails[0] ?? null;
    }
    if (!rawEmail) {
      throw new DomainError(
        'PORTAL_RECIPIENT_EMAIL_REQUIRED',
        422,
        'Cần chọn hoặc nhập địa chỉ email người nhận trước khi gửi email cổng khách hàng',
      );
    }

    const recipientHash = await mailAddressHash(ctx, rawEmail);
    await assertRecipientCooldown(ctx, params.project.id, recipientHash);

    const subject = (
      params.subject ?? defaultSubjectForTarget(params.targetKind, params.project.name, params.itemTitle, params.locale)
    ).slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX);
    const bodyText = (
      params.bodyText ??
      defaultBodyForTarget(params.targetKind, params.project.name, params.portalLink.label, params.itemTitle, params.locale)
    ).slice(0, PORTAL_NOTIFICATION_BODY_MAX);

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: PORTAL_NOTIFICATION_MAIL_SOURCE,
      sourceId: params.targetId,
      templateKey: PORTAL_NOTIFICATION_MAIL_TEMPLATE,
      to: rawEmail,
      subject,
      status: 'queued',
      payload: {
        projectName: params.project.name,
        portalLabel: params.portalLink.label,
        targetKind: params.targetKind,
        subject,
        bodyText,
        brandName: params.portalLink.brand_name,
        locale: params.locale,
        tainted: params.tainted,
      },
    });

    const isSuppressed = mail.status === 'suppressed';
    return {
      partyId: effectivePartyId,
      recipientHash,
      recipientMasked: maskEmail(rawEmail),
      subject,
      bodyText,
      znsChannelConnectionId: null,
      znsTemplateId: null,
      znsParamsJson: null,
      costVnd: '0.0000',
      status: isSuppressed ? 'suppressed' : 'queued',
      mailMessageId: mail.id,
      errorCode: isSuppressed ? 'MAIL_SUPPRESSED' : null,
      pdplConsentSource: null,
      tainted: params.tainted,
      settledAt: isSuppressed ? ctx.now : null,
      queuedZns: false,
      suppressed: isSuppressed,
    };
  }

  if (params.channel === 'zalo_manual') {
    let recipientHash = params.recipientHash ?? null;
    let recipientMasked = 'Khách hàng cổng';
    if (effectivePartyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['phone', 'email', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectivePartyId)
        .executeTakeFirst();
      if (party && party.erased_at === null) {
        const normPhone = normalizeVietnamZnsPhone(party.phone);
        if (normPhone) {
          recipientHash = await mailAddressHash(ctx, znsPhoneHashInput(ctx.orgId, normPhone));
          recipientMasked = maskPhone(normPhone);
        } else if (party.email) {
          const normEmail = party.email.trim().toLowerCase();
          recipientHash = await mailAddressHash(ctx, normEmail);
          recipientMasked = maskEmail(normEmail);
        }
      }
    }
    if (!recipientHash && params.recipientEmail) {
      const normEmail = params.recipientEmail.trim().toLowerCase();
      recipientHash = await mailAddressHash(ctx, normEmail);
      recipientMasked = maskEmail(normEmail);
    }
    if (!recipientHash) {
      recipientHash = await mailAddressHash(ctx, `portal-manual:${ctx.orgId}:${params.portalLink.id}`);
    }

    await assertRecipientCooldown(ctx, params.project.id, recipientHash);

    const bodyText = (
      params.bodyText ??
      defaultBodyForTarget(params.targetKind, params.project.name, params.portalLink.label, params.itemTitle, params.locale)
    ).slice(0, PORTAL_NOTIFICATION_BODY_MAX);

    return {
      partyId: effectivePartyId,
      recipientHash,
      recipientMasked,
      subject: params.subject?.slice(0, PORTAL_NOTIFICATION_SUBJECT_MAX) ?? null,
      bodyText,
      znsChannelConnectionId: null,
      znsTemplateId: null,
      znsParamsJson: null,
      costVnd: '0.0000',
      status: 'sent',
      mailMessageId: null,
      errorCode: null,
      pdplConsentSource: null,
      tainted: params.tainted,
      settledAt: ctx.now,
      queuedZns: false,
      suppressed: false,
    };
  }

  // Channel === 'zns': strictly opt-in BYO Zalo ZNS with proven PDPL consent & atomic monthly VND cap.
  if (!effectivePartyId) {
    throw new DomainError(
      'PORTAL_ZNS_PARTY_REQUIRED',
      422,
      'Cần gắn khách hàng (party) hợp lệ cho dự án hoặc thông báo để gửi Zalo ZNS',
    );
  }
  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'phone', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', effectivePartyId)
    .executeTakeFirst();
  if (!party || party.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng để gửi Zalo ZNS');
  }

  const consentMap = await resolvePortalZnsConsents(ctx, [party]);
  const resolved = consentMap.get(party.id);
  if (!resolved || !resolved.badge.validPhone || !resolved.normalizedPhone || !resolved.phoneHash) {
    throw new DomainError(
      'PORTAL_ZNS_PHONE_INVALID',
      422,
      'Khách hàng cần có số điện thoại di động Việt Nam hợp lệ để gửi Zalo ZNS',
    );
  }
  if (resolved.badge.revoked) {
    throw new DomainError(
      'PORTAL_ZNS_CONSENT_REVOKED',
      403,
      'Khách hàng đã thu hồi đồng ý nhận thông báo Zalo ZNS (PDPL)',
    );
  }
  if (!resolved.badge.proven || !resolved.badge.consentSource) {
    throw new DomainError(
      'PORTAL_ZNS_CONSENT_REQUIRED',
      403,
      'Cần có xác nhận đồng ý PDPL hợp lệ trước khi gửi Zalo ZNS cho khách hàng này',
    );
  }

  // Lock org-month cap BEFORE recipient cooldown for a deterministic lock order matching portal_notification_enforce_zns_cap().
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`ludy_projects.portal_zns_cap:${ctx.orgId}:${params.monthKey}`}, 0)
    )
  `.execute(ctx.trx);

  const settings = await ctx.trx
    .selectFrom('ludy_projects.portal_messaging_settings')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  const templateId = settings ? templateIdForTargetKind(settings, params.targetKind) : null;
  if (!settings?.zns_enabled || !settings.zns_channel_connection_id || !templateId) {
    throw new DomainError(
      'PORTAL_ZNS_NOT_ENABLED',
      403,
      'Tổ chức chưa bật Zalo ZNS hoặc chưa cấu hình mã mẫu ZNS cho loại thông báo này',
    );
  }

  const { rows: connRows } = await sql<{ status: string }>`
    SELECT status
    FROM ludy_kernel.channel_connection
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ${settings.zns_channel_connection_id}::uuid
      AND provider = 'zalo_oa'
  `.execute(ctx.trx);
  if (connRows[0]?.status !== 'active') {
    throw new DomainError('PORTAL_ZNS_CONNECTION_INACTIVE', 403, 'Kết nối Zalo OA đã chọn chưa hoạt động');
  }

  const unitCost = money(settings.zns_unit_cost_vnd);
  const monthlyCap = money(settings.zns_monthly_cap_vnd);
  const { rows: spentRows } = await sql<{ spent: string }>`
    SELECT COALESCE(SUM(cost_vnd), 0)::text AS spent
    FROM ludy_projects.portal_notification
    WHERE org_id = ${ctx.orgId}::uuid
      AND month_key = ${params.monthKey}
      AND channel = 'zns'
      AND status IN ('queued', 'claimed', 'sent', 'unknown')
  `.execute(ctx.trx);
  const spent = money(spentRows[0]?.spent ?? '0');
  if (!monthlyCap.gt(0) || !unitCost.gt(0) || spent.plus(unitCost).gt(monthlyCap)) {
    throw new DomainError('PORTAL_ZNS_MONTHLY_CAP_REACHED', 429, 'Đã chạm hạn mức chi tiêu Zalo ZNS trong tháng');
  }

  await assertRecipientCooldown(ctx, params.project.id, resolved.phoneHash);

  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const znsParams = buildPortalZnsParams({
    orgName: tenant?.name ?? 'Ludy',
    projectName: params.project.name,
    portalLabel: params.portalLink.label,
    itemTitle: params.itemTitle,
    targetKind: params.targetKind,
  });

  // ZNS always uses server-derived template parameters only; never passes free/AI bodyText to Zalo.
  const auditBody = defaultBodyForTarget(
    params.targetKind,
    params.project.name,
    params.portalLink.label,
    params.itemTitle,
    params.locale,
  );

  return {
    partyId: party.id,
    recipientHash: resolved.phoneHash,
    recipientMasked: maskPhone(resolved.normalizedPhone),
    subject: null,
    bodyText: auditBody,
    znsChannelConnectionId: settings.zns_channel_connection_id,
    znsTemplateId: templateId,
    znsParamsJson: znsParams,
    costVnd: formatVnd4(unitCost.toString()),
    status: 'queued',
    mailMessageId: null,
    errorCode: null,
    pdplConsentSource: resolved.badge.consentSource,
    tainted: false,
    settledAt: null,
    queuedZns: true,
    suppressed: false,
  };
}

// ============================================================================
// 1. Messaging settings (get / set)
// ============================================================================

const portalMessagingSettingsGet = defineQuery({
  name: 'projects.portal.messaging_settings.get',
  input: zPortalMessagingSettingsGetInput,
  access: READERS,
  handler: async (ctx): Promise<PortalMessagingSettingsGetResult> => {
    assertHumanUser(ctx);
    const settings = await readSettingsView(ctx, new Date());
    return { settings };
  },
});

const portalMessagingSettingsSet = defineCommand({
  name: 'projects.portal.messaging_settings.set',
  input: zPortalMessagingSettingsSetInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [SETTINGS_WRITE],
  handler: async (ctx, input): Promise<PortalMessagingSettingsSetResult> => {
    assertHumanUser(ctx);

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_projects.portal_messaging_settings:${ctx.orgId}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_messaging_settings')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const prevZnsEnabled = existing?.zns_enabled ?? false;
    const prevConnId = existing?.zns_channel_connection_id ?? null;
    const prevDeliverableTpl = existing?.zns_deliverable_template_id ?? null;
    const prevChangeOrderTpl = existing?.zns_change_order_template_id ?? null;
    const prevDocReqTpl = existing?.zns_doc_request_template_id ?? null;
    const prevPaymentTpl = existing?.zns_payment_template_id ?? null;
    const prevUpdateTpl = existing?.zns_update_template_id ?? null;
    const prevUnitCost = money(existing?.zns_unit_cost_vnd ?? '0');
    const prevMonthlyCap = money(existing?.zns_monthly_cap_vnd ?? '0');

    const nextZnsEnabled = input.znsEnabled ?? prevZnsEnabled;
    const nextConnId = input.znsChannelConnectionId !== undefined ? input.znsChannelConnectionId : prevConnId;
    const nextDeliverableTpl =
      input.znsDeliverableTemplateId !== undefined ? input.znsDeliverableTemplateId : prevDeliverableTpl;
    const nextChangeOrderTpl =
      input.znsChangeOrderTemplateId !== undefined ? input.znsChangeOrderTemplateId : prevChangeOrderTpl;
    const nextDocReqTpl =
      input.znsDocRequestTemplateId !== undefined ? input.znsDocRequestTemplateId : prevDocReqTpl;
    const nextPaymentTpl =
      input.znsPaymentTemplateId !== undefined ? input.znsPaymentTemplateId : prevPaymentTpl;
    const nextUpdateTpl =
      input.znsUpdateTemplateId !== undefined ? input.znsUpdateTemplateId : prevUpdateTpl;
    const nextUnitCost = input.znsUnitCostVnd !== undefined ? money(input.znsUnitCostVnd) : prevUnitCost;
    const nextMonthlyCap = input.znsMonthlyCapVnd !== undefined ? money(input.znsMonthlyCapVnd) : prevMonthlyCap;
    const nextReminderSweepEnabled = input.reminderSweepEnabled ?? (existing?.reminder_sweep_enabled ?? true);
    const nextReminderStaleDays = input.reminderStaleDays ?? (existing?.reminder_stale_days ?? 3);

    if (nextUnitCost.lt(0) || nextUnitCost.gt(1_000_000)) {
      throw new DomainError('PORTAL_INVALID_ZNS_COST', 422, 'Đơn giá Zalo ZNS không hợp lệ');
    }
    if (nextMonthlyCap.lt(0) || nextMonthlyCap.gt(100_000_000_000)) {
      throw new DomainError('PORTAL_INVALID_ZNS_CAP', 422, 'Hạn mức tháng Zalo ZNS không hợp lệ');
    }

    const sensitiveZnsChange =
      (nextZnsEnabled && !prevZnsEnabled) ||
      nextConnId !== prevConnId ||
      nextDeliverableTpl !== prevDeliverableTpl ||
      nextChangeOrderTpl !== prevChangeOrderTpl ||
      nextDocReqTpl !== prevDocReqTpl ||
      nextPaymentTpl !== prevPaymentTpl ||
      nextUpdateTpl !== prevUpdateTpl ||
      !nextUnitCost.eq(prevUnitCost) ||
      nextMonthlyCap.gt(prevMonthlyCap);

    if (sensitiveZnsChange) {
      if (ctx.role !== 'owner') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu tổ chức mới được bật Zalo ZNS, đổi kết nối/mẫu ZNS, thay đổi đơn giá hoặc nâng hạn mức chi tiêu',
        );
      }
      if (!hasFreshMfa(ctx.actor)) {
        throw new DomainError(
          'STEP_UP_REQUIRED',
          403,
          'Cần xác thực 2 bước (MFA) gần đây để bật Zalo ZNS, đổi kết nối/mẫu, thay đổi đơn giá hoặc nâng hạn mức tháng',
        );
      }
    }

    if (nextZnsEnabled) {
      if (!nextConnId) {
        throw new DomainError('PORTAL_ZNS_CONNECTION_REQUIRED', 422, 'Cần chọn kết nối Zalo OA đang hoạt động trước khi bật Zalo ZNS');
      }
      const { rows: connRows } = await sql<{ provider: string; status: string }>`
        SELECT provider, status
        FROM ludy_kernel.channel_connection
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${nextConnId}::uuid
      `.execute(ctx.trx);
      const conn = connRows[0];
      if (!conn || conn.provider !== 'zalo_oa' || conn.status !== 'active') {
        throw new DomainError('PORTAL_ZNS_CONNECTION_INACTIVE', 422, 'Kết nối Zalo OA đã chọn chưa hoạt động');
      }
      if (!nextDeliverableTpl && !nextChangeOrderTpl && !nextDocReqTpl && !nextPaymentTpl && !nextUpdateTpl) {
        throw new DomainError('PORTAL_ZNS_TEMPLATE_REQUIRED', 422, 'Cần cấu hình ít nhất một mã mẫu Zalo ZNS đã duyệt');
      }
      if (!nextUnitCost.gt(0)) {
        throw new DomainError('PORTAL_ZNS_UNIT_COST_REQUIRED', 422, 'Đơn giá Zalo ZNS phải lớn hơn 0 VND khi bật');
      }
      if (!nextMonthlyCap.gt(0)) {
        throw new DomainError('PORTAL_ZNS_CAP_REQUIRED', 422, 'Hạn mức tháng Zalo ZNS phải lớn hơn 0 VND khi bật');
      }
    }

    const unitCostStr = formatVnd4(nextUnitCost.toString());
    const monthlyCapStr = formatVnd4(nextMonthlyCap.toString());

    if (existing) {
      await ctx.trx
        .updateTable('ludy_projects.portal_messaging_settings')
        .set({
          zns_enabled: nextZnsEnabled,
          zns_channel_connection_id: nextConnId,
          zns_deliverable_template_id: nextDeliverableTpl,
          zns_change_order_template_id: nextChangeOrderTpl,
          zns_doc_request_template_id: nextDocReqTpl,
          zns_payment_template_id: nextPaymentTpl,
          zns_update_template_id: nextUpdateTpl,
          zns_unit_cost_vnd: unitCostStr,
          zns_monthly_cap_vnd: monthlyCapStr,
          reminder_sweep_enabled: nextReminderSweepEnabled,
          reminder_stale_days: nextReminderStaleDays,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_projects.portal_messaging_settings')
        .values({
          org_id: ctx.orgId,
          zns_enabled: nextZnsEnabled,
          zns_channel_connection_id: nextConnId,
          zns_deliverable_template_id: nextDeliverableTpl,
          zns_change_order_template_id: nextChangeOrderTpl,
          zns_doc_request_template_id: nextDocReqTpl,
          zns_payment_template_id: nextPaymentTpl,
          zns_update_template_id: nextUpdateTpl,
          zns_unit_cost_vnd: unitCostStr,
          zns_monthly_cap_vnd: monthlyCapStr,
          reminder_sweep_enabled: nextReminderSweepEnabled,
          reminder_stale_days: nextReminderStaleDays,
          updated_by: ctx.actor.userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }

    ctx.audit({
      znsEnabled: nextZnsEnabled,
      znsMonthlyCapVnd: monthlyCapStr,
      reminderSweepEnabled: nextReminderSweepEnabled,
      reminderStaleDays: nextReminderStaleDays,
    });

    const settings = await readSettingsView(ctx, ctx.now);
    return { settings };
  },
});

// ============================================================================
// 2. Portal ZNS PDPL Consent (confirm / revoke)
// ============================================================================

const portalZnsConsentConfirm = defineCommand({
  name: 'projects.portal.zns_consent.confirm',
  input: zPortalZnsConsentConfirmInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [CONSENT_WRITE],
  handler: async (ctx, input): Promise<PortalZnsConsentResult> => {
    assertHumanUser(ctx);

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'phone', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party || party.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    }

    const normalized = normalizeVietnamZnsPhone(party.phone);
    if (!normalized) {
      throw new DomainError(
        'PORTAL_ZNS_PHONE_INVALID',
        422,
        'Khách hàng cần có số điện thoại di động Việt Nam hợp lệ để xác nhận đồng ý Zalo ZNS',
      );
    }

    const phoneHash = await mailAddressHash(ctx, znsPhoneHashInput(ctx.orgId, normalized));
    const phoneLast3 = normalized.slice(-3);
    const consentVersion = input.consentVersion ?? PORTAL_ZNS_CONSENT_VERSION;

    // Serialize concurrent confirm/revoke mutations for the same (org_id, party_id) so UNIQUE never races.
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_projects.portal_zns_consent:${ctx.orgId}:${party.id}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_zns_consent')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .executeTakeFirst();

    let saved: {
      id: string;
      party_id: string;
      phone_last3: string;
      consent_version: string;
      confirmed_at: Date | string;
      revoked_at: Date | string | null;
    };

    if (existing) {
      saved = await ctx.trx
        .updateTable('ludy_projects.portal_zns_consent')
        .set({
          phone_hash: phoneHash,
          phone_last3: phoneLast3,
          consent_version: consentVersion,
          confirmed_by: ctx.actor.userId,
          confirmed_at: ctx.now,
          revoked_by: null,
          revoked_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'party_id', 'phone_last3', 'consent_version', 'confirmed_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
    } else {
      saved = await ctx.trx
        .insertInto('ludy_projects.portal_zns_consent')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          phone_hash: phoneHash,
          phone_last3: phoneLast3,
          consent_version: consentVersion,
          confirmed_by: ctx.actor.userId,
          confirmed_at: ctx.now,
          revoked_by: null,
          revoked_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'party_id', 'phone_last3', 'consent_version', 'confirmed_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
    }

    ctx.audit({
      consentId: saved.id,
      partyId: saved.party_id,
      consentVersion: saved.consent_version,
      action: 'confirm',
    });

    return {
      id: saved.id,
      partyId: saved.party_id,
      phoneLast3: saved.phone_last3,
      consentVersion: saved.consent_version,
      confirmedAt: toIso(saved.confirmed_at)!,
      revokedAt: toIso(saved.revoked_at),
    };
  },
});

const portalZnsConsentRevoke = defineCommand({
  name: 'projects.portal.zns_consent.revoke',
  input: zPortalZnsConsentRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [CONSENT_WRITE],
  handler: async (ctx, input): Promise<PortalZnsConsentResult> => {
    assertHumanUser(ctx);

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'phone', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    }

    // Serialize concurrent confirm/revoke mutations for the same (org_id, party_id) so UNIQUE never races.
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_projects.portal_zns_consent:${ctx.orgId}:${party.id}`}, 0)
      )
    `.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_zns_consent')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .executeTakeFirst();

    let saved: {
      id: string;
      party_id: string;
      phone_last3: string;
      consent_version: string;
      confirmed_at: Date | string;
      revoked_at: Date | string | null;
    };

    if (existing) {
      saved = await ctx.trx
        .updateTable('ludy_projects.portal_zns_consent')
        .set({
          revoked_by: ctx.actor.userId,
          revoked_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'party_id', 'phone_last3', 'consent_version', 'confirmed_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
    } else {
      const normalized = party.erased_at === null ? normalizeVietnamZnsPhone(party.phone) : null;
      const phoneHash = normalized
        ? await mailAddressHash(ctx, znsPhoneHashInput(ctx.orgId, normalized))
        : await mailAddressHash(ctx, `portal-zns-revoked:${ctx.orgId}:${party.id}`);
      const phoneLast3 = normalized ? normalized.slice(-3) : '***';

      saved = await ctx.trx
        .insertInto('ludy_projects.portal_zns_consent')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          phone_hash: phoneHash,
          phone_last3: phoneLast3,
          consent_version: PORTAL_ZNS_CONSENT_VERSION,
          confirmed_by: ctx.actor.userId,
          confirmed_at: ctx.now,
          revoked_by: ctx.actor.userId,
          revoked_at: ctx.now,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'party_id', 'phone_last3', 'consent_version', 'confirmed_at', 'revoked_at'])
        .executeTakeFirstOrThrow();
    }

    ctx.audit({
      consentId: saved.id,
      partyId: saved.party_id,
      action: 'revoke',
    });

    return {
      id: saved.id,
      partyId: saved.party_id,
      phoneLast3: saved.phone_last3,
      consentVersion: saved.consent_version,
      confirmedAt: toIso(saved.confirmed_at)!,
      revokedAt: toIso(saved.revoked_at),
    };
  },
});

// ============================================================================
// 3. Recipients & History Queries
// ============================================================================

const portalNotificationRecipients = defineQuery({
  name: 'projects.portal.notification.recipients',
  input: zPortalNotificationRecipientsInput,
  access: READERS,
  handler: async (ctx, input): Promise<PortalNotificationRecipientsResult> => {
    assertHumanUser(ctx);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);

    const [settingsRow, linkRows, clientParty] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.portal_messaging_settings')
        .select(['zns_enabled'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      input.portalLinkId
        ? ctx.trx
            .selectFrom('ludy_projects.portal_link')
            .select(['id', 'allowed_emails'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', input.portalLinkId)
            .execute()
        : ctx.trx
            .selectFrom('ludy_projects.portal_link')
            .select(['id', 'allowed_emails'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('revoked_at', 'is', null)
            .execute(),
      project.client_party_id
        ? ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'name', 'email', 'phone', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', project.client_party_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const emailSet = new Set<string>();
    for (const link of linkRows) {
      for (const raw of link.allowed_emails ?? []) {
        const cleaned = raw.trim().toLowerCase();
        if (cleaned) emailSet.add(cleaned);
      }
    }
    if (clientParty && clientParty.erased_at === null && clientParty.email) {
      const cleaned = clientParty.email.trim().toLowerCase();
      if (cleaned) emailSet.add(cleaned);
    }

    const emails = [...emailSet];
    const emailHashMap = emails.length > 0 ? await mailAddressHashes(ctx, emails) : new Map<string, string>();
    const znsConsentMap =
      clientParty && clientParty.erased_at === null
        ? await resolvePortalZnsConsents(ctx, [clientParty])
        : new Map<string, PortalZnsConsentResolved>();
    const partyConsent = clientParty ? znsConsentMap.get(clientParty.id) : undefined;

    const allHashes = new Set<string>(emailHashMap.values());
    if (partyConsent?.phoneHash) allHashes.add(partyConsent.phoneHash);

    const hashList = [...allHashes];
    const [suppressedRows, cooldownRows] =
      hashList.length > 0
        ? await Promise.all([
            ctx.trx
              .selectFrom('ludy_kernel.mail_suppression')
              .select(['to_hash'])
              .where('org_id', '=', ctx.orgId)
              .where('to_hash', 'in', hashList)
              .where('lifted_at', 'is', null)
              .where('scope', '=', 'all')
              .execute(),
            sql<{ recipient_hash: string; n: number }>`
              SELECT pn.recipient_hash, COUNT(*)::int AS n
              FROM ludy_projects.portal_notification pn
              LEFT JOIN ludy_kernel.mail_message mm
                ON mm.org_id = pn.org_id
               AND mm.id = pn.mail_message_id
              WHERE pn.org_id = ${ctx.orgId}::uuid
                AND pn.project_id = ${project.id}::uuid
                AND pn.recipient_hash = ANY(${hashList}::text[])
                AND (
                  CASE
                    WHEN pn.channel = 'email' AND mm.status IS NOT NULL THEN
                      CASE mm.status
                        WHEN 'queued' THEN 'queued'
                        WHEN 'sending' THEN 'claimed'
                        WHEN 'sent' THEN 'sent'
                        WHEN 'delivered' THEN 'sent'
                        WHEN 'suppressed' THEN 'suppressed'
                        WHEN 'ambiguous' THEN 'unknown'
                        ELSE 'failed'
                      END
                    ELSE pn.status
                  END
                ) IN ('queued', 'claimed', 'sent', 'unknown')
                AND COALESCE(pn.approved_at, pn.created_at) > pg_catalog.now() - (${PORTAL_NOTIFICATION_COOLDOWN_HOURS}::text || ' hours')::interval
              GROUP BY pn.recipient_hash
            `.execute(ctx.trx),
          ])
        : [[], { rows: [] as Array<{ recipient_hash: string; n: number }> }];

    const suppressedHashes = new Set(suppressedRows.map((r) => r.to_hash));
    const cooldownMap = new Map(cooldownRows.rows.map((r) => [r.recipient_hash, r.n]));
    const znsEnabled = settingsRow?.zns_enabled ?? false;
    const recipients: PortalNotificationRecipient[] = [];

    if (clientParty && clientParty.erased_at === null && partyConsent?.phoneHash && partyConsent.normalizedPhone) {
      const channelHints: PortalNotificationChannel[] = ['zalo_manual'];
      if (znsEnabled && partyConsent.badge.proven) channelHints.unshift('zns');
      recipients.push({
        kind: 'party',
        partyId: clientParty.id,
        partyName: clientParty.name,
        recipientHash: partyConsent.phoneHash,
        recipientMasked: maskPhone(partyConsent.normalizedPhone),
        channelHints,
        suppressed: false,
        cooldownUsed: cooldownMap.get(partyConsent.phoneHash) ?? 0,
        cooldownLimit: PORTAL_NOTIFICATION_COOLDOWN_LIMIT,
        znsConsent: partyConsent.badge,
      });
    }

    const partyEmailNorm = clientParty && clientParty.erased_at === null ? clientParty.email?.trim().toLowerCase() ?? null : null;
    for (const email of emails) {
      const hash = emailHashMap.get(email);
      if (!hash) continue;
      const isClientPartyEmail = partyEmailNorm !== null && partyEmailNorm === email;
      recipients.push({
        kind: 'email',
        partyId: isClientPartyEmail && clientParty ? clientParty.id : null,
        partyName: isClientPartyEmail && clientParty ? clientParty.name : null,
        recipientHash: hash,
        recipientMasked: maskEmail(email),
        channelHints: ['email', 'zalo_manual'],
        suppressed: suppressedHashes.has(hash),
        cooldownUsed: cooldownMap.get(hash) ?? 0,
        cooldownLimit: PORTAL_NOTIFICATION_COOLDOWN_LIMIT,
        znsConsent: isClientPartyEmail && partyConsent ? partyConsent.badge : null,
      });
    }

    return {
      projectId: project.id,
      znsEnabled,
      recipients,
    };
  },
});

const portalNotificationList = defineQuery({
  name: 'projects.portal.notification.list',
  input: zPortalNotificationListInput,
  access: READERS,
  handler: async (ctx, input): Promise<PortalNotificationListResult> => {
    assertHumanUser(ctx);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const isManager = canManageProject(ctx.role, ctx.actor.userId, project.owner_user_id);
    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const limit = Math.min(input.limit ?? 30, PORTAL_NOTIFICATION_LIST_LIMIT_MAX);

    const effectiveStatusSql = sql<string>`CASE
      WHEN pn.channel = 'email' AND pn.status = 'queued' AND mm.status IN ('sent', 'delivered') THEN 'sent'
      WHEN pn.channel = 'email' AND pn.status = 'queued' AND mm.status = 'suppressed' THEN 'suppressed'
      WHEN pn.channel = 'email' AND pn.status = 'queued' AND mm.status = 'ambiguous' THEN 'unknown'
      WHEN pn.channel = 'email' AND pn.status = 'queued' AND mm.status IN ('failed', 'bounced', 'complained') THEN 'failed'
      ELSE pn.status
    END`;

    let q = ctx.trx
      .selectFrom('ludy_projects.portal_notification as pn')
      .leftJoin('ludy_kernel.mail_message as mm', (join) =>
        join.onRef('mm.org_id', '=', 'pn.org_id').onRef('mm.id', '=', 'pn.mail_message_id'),
      )
      .select([
        'pn.id',
        'pn.project_id',
        'pn.portal_link_id',
        'pn.party_id',
        'pn.target_kind',
        'pn.target_id',
        'pn.reminder_key',
        'pn.channel',
        'pn.status',
        effectiveStatusSql.as('effective_status'),
        'pn.source',
        'pn.recipient_masked',
        'pn.subject',
        'pn.body_text',
        'pn.zns_template_id',
        'pn.month_key',
        'pn.cost_vnd',
        'pn.mail_message_id',
        'pn.provider_msg_id',
        'pn.error_code',
        'pn.pdpl_consent_source',
        'pn.tainted',
        'pn.created_by',
        'pn.approved_by',
        'pn.approved_at',
        'pn.claimed_at',
        'pn.settled_at',
        'pn.created_at',
        'pn.updated_at',
      ])
      .where('pn.org_id', '=', ctx.orgId)
      .where('pn.project_id', '=', project.id);

    if (input.status) q = q.where(effectiveStatusSql, '=', input.status);
    if (input.channel) q = q.where('pn.channel', '=', input.channel);
    if (input.targetKind) q = q.where('pn.target_kind', '=', input.targetKind);
    if (input.cursor) q = q.where('pn.id', '<', input.cursor);

    const rows = await q.orderBy('pn.id', 'desc').limit(limit + 1).execute();
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1]?.id ?? null : null;

    let monthlyZnsSummary: PortalMonthlyZnsSummary | null = null;
    if (isOrgAdmin) {
      const monthKey = portalNotificationMonthKey(new Date());
      const [settingsRow, usageResult] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_projects.portal_messaging_settings')
          .select(['zns_monthly_cap_vnd'])
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst(),
        sql<{ used_vnd: string; queued_count: number; sent_count: number }>`
          SELECT
            COALESCE(SUM(CASE WHEN status IN ('queued', 'claimed', 'sent', 'unknown') THEN cost_vnd ELSE 0 END), 0)::text AS used_vnd,
            COUNT(*) FILTER (WHERE status IN ('queued', 'claimed'))::int AS queued_count,
            COUNT(*) FILTER (WHERE status = 'sent')::int AS sent_count
          FROM ludy_projects.portal_notification
          WHERE org_id = ${ctx.orgId}::uuid
            AND month_key = ${monthKey}
            AND channel = 'zns'
        `.execute(ctx.trx),
      ]);
      const cap = formatVnd4(settingsRow?.zns_monthly_cap_vnd ?? '0');
      const used = formatVnd4(usageResult.rows[0]?.used_vnd ?? '0');
      const remDec = money(cap).minus(money(used));
      monthlyZnsSummary = {
        monthKey,
        usedVnd: used,
        capVnd: cap,
        remainingVnd: formatVnd4(remDec.lt(0) ? '0' : remDec.toString()),
        queuedCount: usageResult.rows[0]?.queued_count ?? 0,
        sentCount: usageResult.rows[0]?.sent_count ?? 0,
      };
    }

    return {
      items: pageRows.map((row) => mapNotificationRow({ ...row, status: row.effective_status }, isManager)),
      nextCursor,
      isManager,
      monthlyZnsSummary,
    };
  },
});

// ============================================================================
// 4. Send / Approve-Send / Dismiss Commands
// ============================================================================

const portalNotificationCreateAndSend = defineCommand({
  name: 'projects.portal.notification.create_and_send',
  input: zPortalNotificationCreateAndSendInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [NOTIFICATION_INSERT_WRITE, MAIL_MESSAGE_WRITE],
  handler: async (ctx, input): Promise<PortalNotificationSendResult> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    const userId = assertCanWritePortalNotification(ctx, project);

    const portalLink = await resolveActivePortalLink(ctx.trx, ctx.orgId, project.id, input.portalLinkId, ctx.now);
    const itemTitle = await resolveTargetTitle(ctx.trx, ctx.orgId, project.id, portalLink.id, input.targetKind, input.targetId);
    const monthKey = portalNotificationMonthKey(ctx.now);

    const prepared = await prepareChannelDispatch(ctx, {
      project,
      portalLink,
      targetKind: input.targetKind,
      targetId: input.targetId,
      itemTitle,
      channel: input.channel,
      partyId: input.partyId ?? null,
      recipientEmail: input.recipientEmail,
      recipientHash: input.recipientHash,
      subject: input.subject,
      bodyText: input.bodyText,
      locale: input.locale ?? 'vi',
      tainted: input.tainted ?? false,
      monthKey,
    });

    const inserted = await ctx.trx
      .insertInto('ludy_projects.portal_notification')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        portal_link_id: portalLink.id,
        party_id: prepared.partyId,
        target_kind: input.targetKind,
        target_id: input.targetId,
        reminder_key: null,
        channel: input.channel,
        status: prepared.status,
        source: 'manual',
        recipient_hash: prepared.recipientHash,
        recipient_masked: prepared.recipientMasked,
        subject: prepared.subject,
        body_text: prepared.bodyText,
        zns_channel_connection_id: prepared.znsChannelConnectionId,
        zns_template_id: prepared.znsTemplateId,
        zns_params_json: prepared.znsParamsJson ? JSON.stringify(prepared.znsParamsJson) : null,
        month_key: monthKey,
        cost_vnd: prepared.costVnd,
        mail_message_id: prepared.mailMessageId,
        provider_msg_id: null,
        error_code: prepared.errorCode,
        pdpl_consent_source: prepared.pdplConsentSource,
        tainted: prepared.tainted,
        created_by: userId,
        approved_by: userId,
        approved_at: ctx.now,
        claimed_at: null,
        settled_at: prepared.settledAt,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch(mapPgZnsCapError);

    if (prepared.queuedZns) {
      await ctx.emit('projects.portal.zns_queued', {
        notificationId: inserted.id,
        projectId: project.id,
      });
    }

    ctx.audit({
      notificationId: inserted.id,
      projectId: project.id,
      targetKind: input.targetKind,
      targetId: input.targetId,
      channel: input.channel,
      status: inserted.status,
      costVnd: prepared.costVnd,
    });

    return {
      notification: mapNotificationRow(inserted, true),
      queuedZns: prepared.queuedZns,
      suppressed: prepared.suppressed,
    };
  },
});

const portalNotificationApproveSend = defineCommand({
  name: 'projects.portal.notification.approve_send',
  input: zPortalNotificationApproveSendInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [NOTIFICATION_UPDATE_WRITE, MAIL_MESSAGE_WRITE],
  handler: async (ctx, input): Promise<PortalNotificationSendResult> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    const userId = assertCanWritePortalNotification(ctx, project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_notification')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.notificationId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('PORTAL_NOTIFICATION_NOT_FOUND', 404, 'Không tìm thấy thông báo cổng khách hàng');
    }
    if (existing.status !== 'pending_approval') {
      throw new DomainError(
        'PORTAL_NOTIFICATION_NOT_PENDING',
        409,
        'Thông báo này không ở trạng thái chờ duyệt gửi',
      );
    }
    if (!existing.portal_link_id) {
      throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Thông báo không còn liên kết cổng khách hàng hợp lệ');
    }

    const portalLink = await resolveActivePortalLink(ctx.trx, ctx.orgId, project.id, existing.portal_link_id, ctx.now);
    const targetKind = existing.target_kind as PortalNotificationTargetKind;
    const itemTitle = await resolveTargetTitle(
      ctx.trx,
      ctx.orgId,
      project.id,
      portalLink.id,
      targetKind,
      existing.target_id,
      { requirePending: true },
    );
    const channel = (input.channel ?? existing.channel) as PortalNotificationChannel;
    const monthKey = portalNotificationMonthKey(ctx.now);
    const effectiveTainted = existing.tainted
      ? !(input.bodyText !== undefined && input.tainted === false)
      : Boolean(input.tainted);
    const rebuildSweepCopyInEn =
      input.locale === 'en' && existing.source === 'overdue_sweep' && !existing.tainted;

    const prepared = await prepareChannelDispatch(ctx, {
      project,
      portalLink,
      targetKind,
      targetId: existing.target_id,
      itemTitle,
      channel,
      partyId: input.partyId ?? existing.party_id,
      recipientEmail: input.recipientEmail,
      recipientHash: input.recipientHash ?? existing.recipient_hash,
      subject: input.subject ?? (rebuildSweepCopyInEn ? undefined : (existing.subject ?? undefined)),
      bodyText: input.bodyText ?? (rebuildSweepCopyInEn ? undefined : (existing.body_text ?? undefined)),
      locale: input.locale ?? 'vi',
      tainted: effectiveTainted,
      monthKey,
    });

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_notification')
      .set({
        party_id: prepared.partyId,
        channel,
        status: prepared.status,
        recipient_hash: prepared.recipientHash,
        recipient_masked: prepared.recipientMasked,
        subject: prepared.subject,
        body_text: prepared.bodyText,
        zns_channel_connection_id: prepared.znsChannelConnectionId,
        zns_template_id: prepared.znsTemplateId,
        zns_params_json: prepared.znsParamsJson ? JSON.stringify(prepared.znsParamsJson) : null,
        month_key: monthKey,
        cost_vnd: prepared.costVnd,
        mail_message_id: prepared.mailMessageId,
        error_code: prepared.errorCode,
        pdpl_consent_source: prepared.pdplConsentSource,
        tainted: prepared.tainted,
        approved_by: userId,
        approved_at: ctx.now,
        settled_at: prepared.settledAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch(mapPgZnsCapError);

    if (prepared.queuedZns) {
      await ctx.emit('projects.portal.zns_queued', {
        notificationId: updated.id,
        projectId: project.id,
      });
    }

    ctx.audit({
      notificationId: updated.id,
      projectId: project.id,
      channel,
      status: updated.status,
      costVnd: prepared.costVnd,
      action: 'approve_send',
    });

    return {
      notification: mapNotificationRow(updated, true),
      queuedZns: prepared.queuedZns,
      suppressed: prepared.suppressed,
    };
  },
});

const portalNotificationDismiss = defineCommand({
  name: 'projects.portal.notification.dismiss',
  input: zPortalNotificationDismissInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [NOTIFICATION_UPDATE_WRITE],
  handler: async (ctx, input): Promise<PortalNotificationDismissResult> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanWritePortalNotification(ctx, project);

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_notification')
      .set({
        status: 'dismissed',
        settled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.notificationId)
      .where('status', '=', 'pending_approval')
      .returningAll()
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError(
        'PORTAL_NOTIFICATION_NOT_PENDING',
        409,
        'Không tìm thấy lời nhắc chờ duyệt cần bỏ qua',
      );
    }

    ctx.audit({
      notificationId: updated.id,
      projectId: project.id,
      action: 'dismiss',
    });

    return { notification: mapNotificationRow(updated, true) };
  },
});

// ============================================================================
// 5. System Worker Commands & Queries (Overdue Sweep + ZNS Delivery)
// ============================================================================

interface DueReminderCandidate {
  projectId: string;
  projectName: string;
  projectOwnerUserId: string | null;
  clientPartyId: string | null;
  portalLinkId: string;
  portalLabel: string;
  allowedEmails: string[] | null;
  targetKind: PortalNotificationTargetKind;
  targetId: string;
  itemTitle: string;
}

const portalNotificationScanDue = defineCommand({
  name: 'projects.portal.notification.scan_due',
  input: zPortalNotificationScanDueInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [NOTIFICATION_INSERT_WRITE, NOTIFICATION_KERNEL_WRITE],
  handler: async (ctx, input): Promise<PortalNotificationScanDueResult> => {
    assertSystem(ctx);

    const now = input.nowIso ? new Date(input.nowIso) : ctx.now;
    const settings = await ctx.trx
      .selectFrom('ludy_projects.portal_messaging_settings')
      .select(['reminder_sweep_enabled', 'reminder_stale_days'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    if (settings && !settings.reminder_sweep_enabled) {
      return { scanned: 0, created: 0, notified: 0 };
    }

    const staleDays = settings?.reminder_stale_days ?? 3;
    const staleCutoff = new Date(now.getTime() - staleDays * 86_400_000);
    const todayVn = vietnamToday(now);
    const monthKey = portalNotificationMonthKey(now);

    const [deliverableRows, changeOrderRows, docRequestRows, milestoneRows] = await Promise.all([
      sql<{
        project_id: string;
        project_name: string;
        owner_user_id: string | null;
        client_party_id: string | null;
        portal_link_id: string;
        portal_label: string;
        allowed_emails: string[] | null;
        target_id: string;
        item_title: string;
      }>`
        SELECT
          p.id::text AS project_id,
          p.name AS project_name,
          p.owner_user_id::text AS owner_user_id,
          p.client_party_id::text AS client_party_id,
          pl.id::text AS portal_link_id,
          pl.label AS portal_label,
          pl.allowed_emails,
          pt.id::text AS target_id,
          COALESCE(NULLIF(pg_catalog.btrim(pt.client_title), ''), t.title) AS item_title
        FROM ludy_projects.portal_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
        JOIN ludy_projects.portal_link pl
          ON pl.org_id = pt.org_id AND pl.id = pt.portal_link_id
        JOIN ludy_projects.project p
          ON p.org_id = pt.org_id AND p.id = pt.project_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND p.is_template = false
          AND p.status <> 'archived'
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
          AND ludy_projects.portal_link_is_active(pl.id, ${now}::timestamptz)
          AND pt.approval_required = true
          AND pt.created_at <= ${staleCutoff}::timestamptz
          AND (
            NULLIF(pg_catalog.btrim(pt.client_title), '') IS NOT NULL
            OR (
              COALESCE(t.source_ref->>'type', '') NOT LIKE 'meetings.%'
              AND COALESCE(t.source_ref->>'via', '') NOT LIKE 'meetings.%'
              AND NOT (
                COALESCE(t.source_ref->>'type', '') = 'projects.roadmap_item'
                AND COALESCE(t.source_ref->>'id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = pt.org_id
                    AND rs.roadmap_item_id = (t.source_ref->>'id')::uuid
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          )
          AND NOT COALESCE((
            SELECT (
              pf.verdict = 'approved'
              OR (pf.verdict = 'changes_requested' AND pf.resolution_status <> 'resolved')
            )
            FROM ludy_projects.portal_feedback pf
            WHERE pf.org_id = pt.org_id
              AND pf.portal_task_id = pt.id
              AND pf.verdict IN ('approved', 'changes_requested')
            ORDER BY pf.created_at DESC, pf.id DESC
            LIMIT 1
          ), false)
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.portal_notification pn
            WHERE pn.org_id = pt.org_id
              AND pn.reminder_key = 'deliverable_approval:' || pt.id::text
              AND (pn.status = 'pending_approval' OR COALESCE(pn.settled_at, pn.approved_at, pn.created_at) > ${staleCutoff}::timestamptz)
          )
        ORDER BY pt.created_at ASC, pt.id ASC
        LIMIT 50
      `.execute(ctx.trx),
      sql<{
        project_id: string;
        project_name: string;
        owner_user_id: string | null;
        client_party_id: string | null;
        portal_link_id: string;
        portal_label: string;
        allowed_emails: string[] | null;
        target_id: string;
        item_title: string;
      }>`
        SELECT
          p.id::text AS project_id,
          p.name AS project_name,
          p.owner_user_id::text AS owner_user_id,
          p.client_party_id::text AS client_party_id,
          pl.id::text AS portal_link_id,
          pl.label AS portal_label,
          pl.allowed_emails,
          co.id::text AS target_id,
          co.title AS item_title
        FROM ludy_projects.project_change_order co
        JOIN ludy_projects.project p
          ON p.org_id = co.org_id AND p.id = co.project_id
        JOIN LATERAL (
          SELECT l.id, l.label, l.allowed_emails
          FROM ludy_projects.portal_link l
          WHERE l.org_id = co.org_id
            AND l.project_id = co.project_id
            AND l.revoked_at IS NULL
            AND l.expires_at > ${now}::timestamptz
            AND ludy_projects.portal_link_is_active(l.id, ${now}::timestamptz)
            AND (co.portal_link_id IS NULL OR l.id = co.portal_link_id)
          ORDER BY l.created_at DESC, l.id DESC
          LIMIT 1
        ) pl ON true
        WHERE co.org_id = ${ctx.orgId}::uuid
          AND p.is_template = false
          AND p.status <> 'archived'
          AND co.status = 'sent'
          AND co.updated_at <= ${staleCutoff}::timestamptz
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.portal_notification pn
            WHERE pn.org_id = co.org_id
              AND pn.reminder_key = 'change_order:' || co.id::text
              AND (pn.status = 'pending_approval' OR COALESCE(pn.settled_at, pn.approved_at, pn.created_at) > ${staleCutoff}::timestamptz)
          )
        ORDER BY co.updated_at ASC, co.id ASC
        LIMIT 50
      `.execute(ctx.trx),
      sql<{
        project_id: string;
        project_name: string;
        owner_user_id: string | null;
        client_party_id: string | null;
        portal_link_id: string;
        portal_label: string;
        allowed_emails: string[] | null;
        target_id: string;
        item_title: string;
      }>`
        SELECT
          p.id::text AS project_id,
          p.name AS project_name,
          p.owner_user_id::text AS owner_user_id,
          p.client_party_id::text AS client_party_id,
          pl.id::text AS portal_link_id,
          pl.label AS portal_label,
          pl.allowed_emails,
          dr.id::text AS target_id,
          dr.title AS item_title
        FROM ludy_projects.portal_document_request dr
        JOIN ludy_projects.portal_link pl
          ON pl.org_id = dr.org_id AND pl.id = dr.portal_link_id
        JOIN ludy_projects.project p
          ON p.org_id = dr.org_id AND p.id = dr.project_id
        WHERE dr.org_id = ${ctx.orgId}::uuid
          AND p.is_template = false
          AND p.status <> 'archived'
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
          AND ludy_projects.portal_link_is_active(pl.id, ${now}::timestamptz)
          AND dr.status IN ('requested', 'reupload_requested')
          AND (
            (dr.due_on IS NOT NULL AND dr.due_on < ${todayVn}::date)
            OR (dr.due_on IS NULL AND dr.updated_at <= ${staleCutoff}::timestamptz)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.portal_notification pn
            WHERE pn.org_id = dr.org_id
              AND pn.reminder_key = 'doc_request:' || dr.id::text
              AND (pn.status = 'pending_approval' OR COALESCE(pn.settled_at, pn.approved_at, pn.created_at) > ${staleCutoff}::timestamptz)
          )
        ORDER BY dr.updated_at ASC, dr.id ASC
        LIMIT 50
      `.execute(ctx.trx),
      sql<{
        project_id: string;
        project_name: string;
        owner_user_id: string | null;
        client_party_id: string | null;
        portal_link_id: string;
        portal_label: string;
        allowed_emails: string[] | null;
        target_id: string;
        item_title: string;
      }>`
        SELECT
          p.id::text AS project_id,
          p.name AS project_name,
          p.owner_user_id::text AS owner_user_id,
          p.client_party_id::text AS client_party_id,
          pl.id::text AS portal_link_id,
          pl.label AS portal_label,
          pl.allowed_emails,
          pm.id::text AS target_id,
          pm.name AS item_title
        FROM ludy_projects.project_milestone pm
        JOIN ludy_projects.project p
          ON p.org_id = pm.org_id AND p.id = pm.project_id
        JOIN LATERAL (
          SELECT l.id, l.label, l.allowed_emails
          FROM ludy_projects.portal_link l
          WHERE l.org_id = pm.org_id
            AND l.project_id = pm.project_id
            AND l.revoked_at IS NULL
            AND l.expires_at > ${now}::timestamptz
            AND ludy_projects.portal_link_is_active(l.id, ${now}::timestamptz)
            AND l.show_payment_strip = true
          ORDER BY l.created_at DESC, l.id DESC
          LIMIT 1
        ) pl ON true
        WHERE pm.org_id = ${ctx.orgId}::uuid
          AND p.is_template = false
          AND p.status <> 'archived'
          AND pm.billing_status IN ('invoiced', 'partially_collected')
          AND COALESCE(pm.billed_amount, pm.billable_amount, 0) - COALESCE(pm.collected_amount, 0) > 0
          AND (
            (pm.billing_due_on IS NOT NULL AND pm.billing_due_on < ${todayVn}::date)
            OR (pm.billing_due_on IS NULL AND COALESCE(pm.billed_at, pm.accepted_at, pm.updated_at) <= ${staleCutoff}::timestamptz)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_projects.portal_notification pn
            WHERE pn.org_id = pm.org_id
              AND pn.reminder_key = 'milestone_payment:' || pm.id::text
              AND (pn.status = 'pending_approval' OR COALESCE(pn.settled_at, pn.approved_at, pn.created_at) > ${staleCutoff}::timestamptz)
          )
        ORDER BY pm.updated_at ASC, pm.id ASC
        LIMIT 50
      `.execute(ctx.trx),
    ]);

    const candidates: DueReminderCandidate[] = [
      ...deliverableRows.rows.map((r) => ({
        projectId: r.project_id,
        projectName: r.project_name,
        projectOwnerUserId: r.owner_user_id,
        clientPartyId: r.client_party_id,
        portalLinkId: r.portal_link_id,
        portalLabel: r.portal_label,
        allowedEmails: r.allowed_emails,
        targetKind: 'deliverable_approval' as const,
        targetId: r.target_id,
        itemTitle: r.item_title,
      })),
      ...changeOrderRows.rows.map((r) => ({
        projectId: r.project_id,
        projectName: r.project_name,
        projectOwnerUserId: r.owner_user_id,
        clientPartyId: r.client_party_id,
        portalLinkId: r.portal_link_id,
        portalLabel: r.portal_label,
        allowedEmails: r.allowed_emails,
        targetKind: 'change_order' as const,
        targetId: r.target_id,
        itemTitle: r.item_title,
      })),
      ...docRequestRows.rows.map((r) => ({
        projectId: r.project_id,
        projectName: r.project_name,
        projectOwnerUserId: r.owner_user_id,
        clientPartyId: r.client_party_id,
        portalLinkId: r.portal_link_id,
        portalLabel: r.portal_label,
        allowedEmails: r.allowed_emails,
        targetKind: 'doc_request' as const,
        targetId: r.target_id,
        itemTitle: r.item_title,
      })),
      ...milestoneRows.rows.map((r) => ({
        projectId: r.project_id,
        projectName: r.project_name,
        projectOwnerUserId: r.owner_user_id,
        clientPartyId: r.client_party_id,
        portalLinkId: r.portal_link_id,
        portalLabel: r.portal_label,
        allowedEmails: r.allowed_emails,
        targetKind: 'milestone_payment' as const,
        targetId: r.target_id,
        itemTitle: r.item_title,
      })),
    ].slice(0, SCAN_DUE_MAX_ITEMS_PER_ORG);

    if (candidates.length === 0) {
      return { scanned: 0, created: 0, notified: 0 };
    }

    const partyIds = [...new Set(candidates.map((c) => c.clientPartyId).filter((id): id is string => id !== null))];
    const partyRows =
      partyIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'email', 'phone', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', partyIds)
            .execute()
        : [];
    const partyById = new Map(partyRows.map((p) => [p.id, p]));

    const reminderKeys = [...new Set(candidates.map((c) => `${c.targetKind}:${c.targetId}`))];
    const { rows: existingKeyRows } = await sql<{ project_id: string; reminder_key: string }>`
      SELECT DISTINCT project_id::text AS project_id, reminder_key
      FROM ludy_projects.portal_notification
      WHERE org_id = ${ctx.orgId}::uuid
        AND reminder_key = ANY(${reminderKeys}::text[])
        AND (
          status = 'pending_approval'
          OR COALESCE(settled_at, approved_at, created_at) > ${staleCutoff}::timestamptz
        )
    `.execute(ctx.trx);
    const activeReminderKeys = new Set(existingKeyRows.map((r) => `${r.project_id}:${r.reminder_key}`));

    let created = 0;
    const createdByProject = new Map<string, { ownerUserId: string | null; count: number }>();

    for (const item of candidates) {
      const reminderKey = `${item.targetKind}:${item.targetId}`;
      if (activeReminderKeys.has(`${item.projectId}:${reminderKey}`)) continue;

      const party = item.clientPartyId ? partyById.get(item.clientPartyId) : undefined;
      const partyEmail = party && party.erased_at === null ? party.email?.trim().toLowerCase() ?? null : null;
      const allowedEmail = item.allowedEmails?.find((e) => e.trim().length > 0)?.trim().toLowerCase() ?? null;
      const email = partyEmail ?? allowedEmail;

      let channel: PortalNotificationChannel = 'zalo_manual';
      let recipientHash: string;
      let recipientMasked: string;
      if (email) {
        channel = 'email';
        recipientHash = await mailAddressHash(ctx, email);
        recipientMasked = maskEmail(email);
      } else {
        const normPhone = party && party.erased_at === null ? normalizeVietnamZnsPhone(party.phone) : null;
        if (normPhone) {
          recipientHash = await mailAddressHash(ctx, znsPhoneHashInput(ctx.orgId, normPhone));
          recipientMasked = maskPhone(normPhone);
        } else {
          recipientHash = await mailAddressHash(ctx, `portal-manual:${ctx.orgId}:${item.portalLinkId}`);
          recipientMasked = 'Khách hàng cổng';
        }
      }

      const subject = defaultSubjectForTarget(item.targetKind, item.projectName, item.itemTitle);
      const bodyText = defaultBodyForTarget(item.targetKind, item.projectName, item.portalLabel, item.itemTitle);

      const { rows: insertedRows } = await sql<{ id: string }>`
        INSERT INTO ludy_projects.portal_notification (
          org_id,
          project_id,
          portal_link_id,
          party_id,
          target_kind,
          target_id,
          reminder_key,
          channel,
          status,
          source,
          recipient_hash,
          recipient_masked,
          subject,
          body_text,
          zns_template_id,
          zns_params_json,
          month_key,
          cost_vnd,
          mail_message_id,
          provider_msg_id,
          error_code,
          pdpl_consent_source,
          tainted,
          created_by,
          approved_by,
          approved_at,
          claimed_at,
          settled_at,
          created_at,
          updated_at
        )
        VALUES (
          ${ctx.orgId}::uuid,
          ${item.projectId}::uuid,
          ${item.portalLinkId}::uuid,
          ${item.clientPartyId}::uuid,
          ${item.targetKind},
          ${item.targetId}::uuid,
          ${reminderKey},
          ${channel},
          'pending_approval',
          'overdue_sweep',
          ${recipientHash},
          ${recipientMasked},
          ${subject},
          ${bodyText},
          NULL,
          NULL,
          ${monthKey},
          0,
          NULL,
          NULL,
          NULL,
          NULL,
          false,
          NULL,
          NULL,
          NULL,
          NULL,
          NULL,
          ${now}::timestamptz,
          ${now}::timestamptz
        )
        ON CONFLICT (org_id, reminder_key)
          WHERE reminder_key IS NOT NULL AND status = 'pending_approval'
        DO NOTHING
        RETURNING id::text AS id
      `.execute(ctx.trx);

      if (insertedRows.length > 0) {
        created += 1;
        activeReminderKeys.add(`${item.projectId}:${reminderKey}`);
        const prev = createdByProject.get(item.projectId);
        createdByProject.set(item.projectId, {
          ownerUserId: item.projectOwnerUserId,
          count: (prev?.count ?? 0) + 1,
        });
      }
    }

    let notified = 0;
    if (createdByProject.size > 0) {
      const managerRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('role', 'in', ['owner', 'admin'])
        .execute();
      const orgManagerIds = managerRows.map((m) => m.user_id);

      for (const [projectId, info] of createdByProject) {
        const recipients = info.ownerUserId ? [...orgManagerIds, info.ownerUserId] : orgManagerIds;
        notified += await notifyMembers(ctx, {
          kind: PORTAL_REMINDER_NOTIFICATION_KIND,
          users: recipients,
          key: `portal_reminder:${projectId}:${todayVn}`,
          subject: { type: 'projects.project', id: projectId },
          detail: {
            projectId,
            pendingCount: String(info.count),
          },
        });
      }
    }

    ctx.audit({
      scanned: candidates.length,
      created,
      notified,
    });

    return { scanned: candidates.length, created, notified };
  },
});

async function loadVerifiedQueuedZns(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  notificationId: string,
  lockForUpdate: boolean,
): Promise<PortalNotificationZnsReadResult> {
  const lockClause = lockForUpdate ? sql`FOR UPDATE OF pn` : sql``;
  const { rows } = await sql<{
    id: string;
    project_id: string;
    party_id: string | null;
    target_kind: string;
    channel: string;
    status: string;
    claimed_at: Date | string | null;
    recipient_hash: string;
    notif_conn_id: string | null;
    zns_template_id: string | null;
    zns_params_json: Record<string, string> | null;
    zns_enabled: boolean | null;
    settings_conn_id: string | null;
    zns_deliverable_template_id: string | null;
    zns_change_order_template_id: string | null;
    zns_doc_request_template_id: string | null;
    zns_payment_template_id: string | null;
    zns_update_template_id: string | null;
    conn_status: string | null;
    party_phone: string | null;
    party_erased_at: Date | string | null;
  }>`
    SELECT
      pn.id::text AS id,
      pn.project_id::text AS project_id,
      pn.party_id::text AS party_id,
      pn.target_kind,
      pn.channel,
      pn.status,
      pn.claimed_at,
      pn.recipient_hash,
      pn.zns_channel_connection_id::text AS notif_conn_id,
      pn.zns_template_id,
      pn.zns_params_json,
      ms.zns_enabled,
      ms.zns_channel_connection_id::text AS settings_conn_id,
      ms.zns_deliverable_template_id,
      ms.zns_change_order_template_id,
      ms.zns_doc_request_template_id,
      ms.zns_payment_template_id,
      ms.zns_update_template_id,
      cc.status AS conn_status,
      p.phone AS party_phone,
      p.erased_at AS party_erased_at
    FROM ludy_projects.portal_notification pn
    LEFT JOIN ludy_projects.portal_messaging_settings ms
      ON ms.org_id = pn.org_id
    LEFT JOIN ludy_kernel.channel_connection cc
      ON cc.org_id = pn.org_id
     AND cc.id = ms.zns_channel_connection_id
     AND cc.provider = 'zalo_oa'
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = pn.org_id
     AND p.id = pn.party_id
    WHERE pn.org_id = ${ctx.orgId}::uuid
      AND pn.id = ${notificationId}::uuid
    ${lockClause}
  `.execute(ctx.trx);

  const row = rows[0];
  if (!row) return null;
  if (row.channel !== 'zns' || row.status !== 'queued' || row.claimed_at !== null) return null;
  if (!row.zns_enabled || !row.settings_conn_id || row.conn_status !== 'active') return null;
  if (row.notif_conn_id && row.notif_conn_id !== row.settings_conn_id) return null;
  if (!row.zns_template_id || !row.party_id || row.party_erased_at !== null) return null;

  const activeTemplateId = templateIdForTargetKind(
    {
      zns_deliverable_template_id: row.zns_deliverable_template_id,
      zns_change_order_template_id: row.zns_change_order_template_id,
      zns_doc_request_template_id: row.zns_doc_request_template_id,
      zns_payment_template_id: row.zns_payment_template_id,
      zns_update_template_id: row.zns_update_template_id,
    },
    row.target_kind as PortalNotificationTargetKind,
  );
  if (activeTemplateId !== row.zns_template_id) return null;

  const consentMap = await resolvePortalZnsConsents(ctx, [
    { id: row.party_id, phone: row.party_phone, erased_at: row.party_erased_at },
  ]);
  const consent = consentMap.get(row.party_id);
  if (!consent?.badge.proven || consent.badge.revoked || !consent.normalizedPhone || !consent.phoneHash) {
    return null;
  }
  if (consent.phoneHash !== row.recipient_hash) {
    return null;
  }

  const parsedParams = z.record(z.string(), z.string()).safeParse(row.zns_params_json);
  if (!parsedParams.success) return null;

  return {
    notificationId: row.id,
    projectId: row.project_id,
    znsChannelConnectionId: row.settings_conn_id,
    znsTemplateId: row.zns_template_id,
    phone: consent.normalizedPhone,
    templateData: parsedParams.data,
  };
}

const portalNotificationZnsRead = defineQuery({
  name: 'projects.portal.notification.zns_read',
  input: zPortalNotificationZnsReadInput,
  access: 'system',
  handler: async (ctx, input): Promise<PortalNotificationZnsReadResult> => {
    assertSystem(ctx);
    return loadVerifiedQueuedZns(ctx, input.notificationId, false);
  },
});

const portalNotificationZnsClaim = defineCommand({
  name: 'projects.portal.notification.zns_claim',
  input: zPortalNotificationZnsClaimInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_notification', ['status', 'claimed_at', 'updated_at'])],
  handler: async (ctx, input): Promise<PortalNotificationZnsClaimResult> => {
    assertSystem(ctx);

    // Re-verify settings, approved OA connection, template, phone hash, and PDPL consent atomically under FOR UPDATE.
    const verified = await loadVerifiedQueuedZns(ctx, input.notificationId, true);
    if (!verified) {
      return { claimed: false };
    }

    const claimed = await ctx.trx
      .updateTable('ludy_projects.portal_notification')
      .set({
        status: 'claimed',
        claimed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.notificationId)
      .where('channel', '=', 'zns')
      .where('status', '=', 'queued')
      .where('claimed_at', 'is', null)
      .returning(['id'])
      .executeTakeFirst();

    if (!claimed) {
      return { claimed: false };
    }

    ctx.audit({ notificationId: claimed.id, claimed: true });
    return { claimed: true };
  },
});

const portalNotificationZnsSettle = defineCommand({
  name: 'projects.portal.notification.zns_settle',
  input: zPortalNotificationZnsSettleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_notification', [
      'status',
      'provider_msg_id',
      'error_code',
      'settled_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<PortalNotificationZnsSettleResult> => {
    assertSystem(ctx);
    const allowedPrior: PortalNotificationStatus[] = input.onlyUnclaimed ? ['queued'] : ['queued', 'claimed'];

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_notification')
      .set({
        status: input.status,
        provider_msg_id: input.providerMsgId ?? null,
        error_code: input.errorCode ?? null,
        settled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.notificationId)
      .where('channel', '=', 'zns')
      .where('status', 'in', allowedPrior)
      .returning(['id'])
      .executeTakeFirst();

    ctx.audit({
      notificationId: input.notificationId,
      status: input.status,
      settled: Boolean(updated),
      errorCode: input.errorCode ?? null,
    });

    return { settled: Boolean(updated) };
  },
});

const portalNotificationZnsStaleSettle = defineCommand({
  name: 'projects.portal.notification.zns_stale_settle',
  input: zPortalNotificationZnsStaleSettleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_notification', ['status', 'error_code', 'settled_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<PortalNotificationZnsStaleSettleResult> => {
    assertSystem(ctx);
    const cutoff = input.beforeIso
      ? new Date(input.beforeIso)
      : new Date(ctx.now.getTime() - PORTAL_ZNS_STALE_MINUTES * 60_000);

    // 1. Stale claimed rows (provider call may have executed): settle conservatively to 'unknown' (retains monthly cap).
    const { rows: staleClaimed } = await sql<{ id: string }>`
      UPDATE ludy_projects.portal_notification
         SET status = 'unknown',
             error_code = 'STALE_QUEUED',
             settled_at = ${ctx.now}::timestamptz,
             updated_at = ${ctx.now}::timestamptz
       WHERE org_id = ${ctx.orgId}::uuid
         AND channel = 'zns'
         AND status = 'claimed'
         AND claimed_at IS NOT NULL
         AND claimed_at < ${cutoff}::timestamptz
       RETURNING id::text AS id
    `.execute(ctx.trx);

    // 2. Stale unclaimed queued rows (worker never claimed or module turned off): settle to 'failed' (releases monthly cap).
    // Measure age from COALESCE(approved_at, created_at) so an old pending_approval reminder that was just approved is never failed immediately.
    const { rows: staleUnclaimed } = await sql<{ id: string }>`
      UPDATE ludy_projects.portal_notification
         SET status = 'failed',
             error_code = 'STALE_UNCLAIMED',
             settled_at = ${ctx.now}::timestamptz,
             updated_at = ${ctx.now}::timestamptz
       WHERE org_id = ${ctx.orgId}::uuid
         AND channel = 'zns'
         AND status = 'queued'
         AND claimed_at IS NULL
         AND COALESCE(approved_at, created_at) < ${cutoff}::timestamptz
       RETURNING id::text AS id
    `.execute(ctx.trx);

    const totalSettled = staleClaimed.length + staleUnclaimed.length;
    if (totalSettled > 0) {
      ctx.audit({
        settled: totalSettled,
        staleClaimed: staleClaimed.length,
        staleUnclaimed: staleUnclaimed.length,
        cutoff: cutoff.toISOString(),
      });
    }

    return { settled: totalSettled };
  },
});

export const projectPortalNotificationCommands: CommandDef<unknown, unknown>[] = [
  portalMessagingSettingsSet,
  portalZnsConsentConfirm,
  portalZnsConsentRevoke,
  portalNotificationCreateAndSend,
  portalNotificationApproveSend,
  portalNotificationDismiss,
  portalNotificationScanDue,
  portalNotificationZnsClaim,
  portalNotificationZnsSettle,
  portalNotificationZnsStaleSettle,
] as unknown as CommandDef<unknown, unknown>[];

export const projectPortalNotificationQueries: QueryDef<unknown, unknown>[] = [
  portalMessagingSettingsGet,
  portalNotificationRecipients,
  portalNotificationList,
  portalNotificationZnsRead,
] as unknown as QueryDef<unknown, unknown>[];
