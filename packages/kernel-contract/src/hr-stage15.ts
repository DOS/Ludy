// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): HR chat notifications (Telegram Bot & Slack Incoming Webhook)
// with CredentialBroker sealing, worker-only target reads, PDPL link-only deliveries, and /hr/my self-service opt-in.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_CHAT_PROVIDER = 'hr-chat';

export const HR_CHAT_CHANNEL_KINDS = ['telegram', 'slack', 'zalo_oa', 'ludy_messenger'] as const;
export type HrChatChannelKind = (typeof HR_CHAT_CHANNEL_KINDS)[number];
export const zHrChatChannelKind = z.enum(HR_CHAT_CHANNEL_KINDS);

export const HR_SELF_CHAT_LINK_KINDS = ['telegram', 'zalo_oa'] as const;
export type HrSelfChatLinkKind = (typeof HR_SELF_CHAT_LINK_KINDS)[number];
export const zHrSelfChatLinkKind = z.enum(HR_SELF_CHAT_LINK_KINDS);

export const HR_CHAT_DELIVERY_STATUSES = ['queued', 'sending', 'sent', 'failed', 'skipped', 'ambiguous'] as const;
export type HrChatDeliveryStatus = (typeof HR_CHAT_DELIVERY_STATUSES)[number];
export const zHrChatDeliveryStatus = z.enum(HR_CHAT_DELIVERY_STATUSES);

export const HR_CHAT_CHANNELS_MAX = 10;
export const HR_CHAT_LABEL_MAX = 80;
export const HR_CHAT_QUIET_START_HOUR_VN = 21;
export const HR_CHAT_QUIET_END_HOUR_VN = 7;

export const HR_CHAT_SUMMARY_META_KEYS = [
  'event',
  'title',
  'period',
  'count',
  'status',
  'kind',
  'channel_label',
  'employee_name',
  'date',
] as const;

const HR_CHAT_ALLOWED_META_SET = new Set<string>(HR_CHAT_SUMMARY_META_KEYS);
const HR_CHAT_SENSITIVE_VALUE_RE =
  /(bot[0-9]{5,}:|hooks\.slack\.com\/services\/|luong|lương|salary|gross|net_?pay|thue|thuế|tncn|bhxh|bhyt|bhtn|bao hiem|bảo hiểm|cccd|cmnd|iban|so tai khoan|tai khoan|tài khoản|bank_?account|payslip\.pdf)/iu;
// Strip exact uppercase system-generated employee codes (NV-<8 hex>) before scanning,
// because valid UUID hex can contain CCCD (for example NV-1ACCCD07). Normalize to NFC
// and reject adjacent Unicode letters, combining marks, numbers, or underscores so NFD
// Vietnamese diacritics and free-text variants stay scanned. Replace with a space so
// neighbours never concatenate.
const HR_CHAT_SYSTEM_EMPLOYEE_CODE_RE = /(?<![\p{L}\p{M}\p{N}_])NV-[0-9A-F]{8}(?![\p{L}\p{M}\p{N}_])/gu;

function hasHrChatSensitiveValue(value: string): boolean {
  const normalized = value.normalize('NFC');
  return HR_CHAT_SENSITIVE_VALUE_RE.test(normalized.replace(HR_CHAT_SYSTEM_EMPLOYEE_CODE_RE, ' '));
}
const HR_CHAT_GROUP_FORBIDDEN_RE =
  /(payslip|payroll|salary|luong|lương|phieu\s*luong|phiếu\s*lương)/iu;
const HR_CHAT_GROUP_FORBIDDEN_PATH_RE = /(\/hr\/[^\s?#]*(payslip|payroll)|[?&]runId=)/iu;
export const HR_CHAT_DEEP_LINK_PATTERN = /^((?:\/o)?\/[A-Za-z0-9._-]+)?\/hr\/[A-Za-z0-9._/?=&%-]*$/;
const HR_CHAT_DOT_SEGMENT_RE = /(^|\/)\.\.(\/|$)|%2e%2e/i;

export function isValidHrDeepLinkPath(path: string): boolean {
  return (
    path.length >= 4 &&
    path.length <= 256 &&
    HR_CHAT_DEEP_LINK_PATTERN.test(path) &&
    !HR_CHAT_DOT_SEGMENT_RE.test(path)
  );
}

export function buildHrDeepLinkPath(orgSlug: string | null | undefined, relativePath: string): string | null {
  const cleanRel = relativePath.startsWith('/hr/') ? relativePath : `/hr/${relativePath.replace(/^\/+/, '')}`;
  const path = orgSlug && /^[A-Za-z0-9._-]+$/.test(orgSlug) ? `/${orgSlug}${cleanRel}` : cleanRel;
  return isValidHrDeepLinkPath(path) ? path : null;
}

export type HrSummaryMetaResult =
  | { ok: true; value: Record<string, string | number | null> }
  | { ok: false; code: string; message: string };

export function validateHrChatSummaryMeta(
  meta: Record<string, unknown> | undefined,
): HrSummaryMetaResult {
  if (!meta) return { ok: true, value: {} };
  const entries = Object.entries(meta);
  if (entries.length > 12) {
    return { ok: false, code: 'HR_CHAT_SUMMARY_META_TOO_MANY', message: 'Thong tin tom tat thong bao vuot qua gioi han 12 truong' };
  }
  const clean: Record<string, string | number | null> = {};
  for (const [key, value] of entries) {
    if (!HR_CHAT_ALLOWED_META_SET.has(key)) {
      return { ok: false, code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', message: `Truong '${key}' khong nam trong danh sach cho phep gui ra ngoai` };
    }
    if (value === null) {
      clean[key] = null;
      continue;
    }
    if (key === 'count') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) {
        return { ok: false, code: 'HR_CHAT_SUMMARY_META_VALUE_INVALID', message: 'Truong count chi nhan so nguyen khong am tu 0 den 10000' };
      }
      clean[key] = value;
      continue;
    }
    if (typeof value !== 'string') {
      return { ok: false, code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', message: `Truong '${key}' chi cho phep gia tri chuoi an toan` };
    }
    if (value.length > 200 || hasHrChatSensitiveValue(value)) {
      return { ok: false, code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', message: 'Noi dung tom tat khong hop le hoac chua tu khoa nhay cam (luong, thue, BHXH, CCCD)' };
    }
    clean[key] = value;
  }
  if (new TextEncoder().encode(JSON.stringify(clean)).length > 1024) {
    return { ok: false, code: 'HR_CHAT_SUMMARY_META_TOO_LARGE', message: 'Tom tat thong bao vuot qua 1024 byte' };
  }
  return { ok: true, value: clean };
}

export function isHrChatGroupPayloadSafe(input: {
  kind: string;
  summaryMeta?: Record<string, unknown>;
  deepLinkPath?: string;
  text?: string;
}): boolean {
  if (HR_CHAT_GROUP_FORBIDDEN_RE.test(input.kind)) return false;
  const metaCheck = validateHrChatSummaryMeta(input.summaryMeta);
  if (!metaCheck.ok) return false;
  if ('employee_name' in metaCheck.value && metaCheck.value.employee_name !== null) {
    return false;
  }
  for (const val of Object.values(metaCheck.value)) {
    if (typeof val === 'string' && HR_CHAT_GROUP_FORBIDDEN_RE.test(val)) {
      return false;
    }
  }
  if (input.deepLinkPath && HR_CHAT_GROUP_FORBIDDEN_PATH_RE.test(input.deepLinkPath)) {
    return false;
  }
  if (
    input.text &&
    (hasHrChatSensitiveValue(input.text) || HR_CHAT_GROUP_FORBIDDEN_RE.test(input.text))
  ) {
    return false;
  }
  return true;
}

export function formatHrChatNotificationText(input: {
  lang: 'vi' | 'en';
  kind: string;
  summaryMeta: Record<string, unknown>;
  deepLinkUrl: string | null;
}): string {
  const title =
    typeof input.summaryMeta.title === 'string' && input.summaryMeta.title.trim().length > 0
      ? input.summaryMeta.title.trim()
      : input.kind === 'test'
        ? input.lang === 'vi'
          ? 'Ludy HR: Thong bao thu nghiem ket noi kenh thanh cong'
          : 'Ludy HR: Test chat notification delivered'
        : input.kind === 'attendance_reminder'
          ? input.lang === 'vi'
            ? 'Ludy HR: Nhac cham cong hom nay'
            : 'Ludy HR: Attendance check-in/out reminder'
          : input.kind === 'approval_digest'
            ? input.lang === 'vi'
              ? 'Ludy HR: Ban co don nhan su dang cho duyet'
              : 'Ludy HR: Pending HR approvals awaiting review'
            : input.kind === 'shift_roster_published'
              ? input.lang === 'vi'
                ? 'Ludy HR: Lich phan ca tuan moi da duoc phat hanh'
                : 'Ludy HR: Weekly shift roster published'
              : input.kind === 'open_shift_decision'
                ? input.summaryMeta.status === 'approved'
                  ? input.lang === 'vi'
                    ? 'Ludy HR: Dang ky nhan ca trong da duoc duyet'
                    : 'Ludy HR: Open shift claim approved'
                  : input.lang === 'vi'
                    ? 'Ludy HR: Dang ky nhan ca trong khong duoc duyet'
                    : 'Ludy HR: Open shift claim rejected'
                : input.kind === 'open_shift_floater_broadcast'
                  ? input.lang === 'vi'
                    ? 'Ludy HR: Co ca trong moi mo nhan ho tro lien chi nhanh'
                    : 'Ludy HR: Cross-branch open shift available for pickup'
                : input.kind === 'timesheet_published'
                  ? input.lang === 'vi'
                    ? 'Ludy HR: Bang cham cong thang da duoc phat hanh de ban xac nhan'
                    : 'Ludy HR: Monthly timesheet published for your confirmation'
                  : input.kind === 'timesheet_dispute_resolved'
                    ? input.lang === 'vi'
                      ? 'Ludy HR: Khieu nai cham cong thang cua ban da duoc xu ly'
                      : 'Ludy HR: Your monthly timesheet dispute has been resolved'
                    : input.kind === 'offboarding_clearance_reminder'
                      ? input.lang === 'vi'
                        ? 'Ludy HR: Ban co dau muc ban giao nghi viec can hoan tat'
                        : 'Ludy HR: You have pending offboarding clearance items to complete'
                      : input.kind === 'probation_milestone_reminder'
                        ? input.lang === 'vi'
                          ? 'Ludy HR: Nhac moc danh gia thu viec nhan su'
                          : 'Ludy HR: Probation milestone check-in or review reminder'
                        : input.kind === 'recruiting_follow_up_reminder'
                          ? input.lang === 'vi'
                            ? 'Ludy HR: Nhac theo doi ung vien tuyen dung'
                            : 'Ludy HR: Recruiting candidate follow-up reminder'
                          : input.kind === 'contract_lifecycle_reminder'
                            ? input.lang === 'vi'
                              ? 'Ludy HR: Nhac xu ly han hop dong va phu luc lao dong'
                              : 'Ludy HR: Contract expiry and addendum reminder'
                            : input.lang === 'vi'
                              ? 'Ludy HR: Ban co mot cap nhat moi can xem'
                              : 'Ludy HR: You have a new HR update';
  const periodOrDate =
    typeof input.summaryMeta.period === 'string' && input.summaryMeta.period.trim().length > 0
      ? input.summaryMeta.period.trim()
      : typeof input.summaryMeta.date === 'string' && input.summaryMeta.date.trim().length > 0
        ? input.summaryMeta.date.trim()
        : '';
  const note = periodOrDate ? ` (${periodOrDate})` : '';
  const suffix = input.deepLinkUrl ? `\n${input.deepLinkUrl}` : '';
  return `${title}${note}${suffix}`;
}

export const zHrChatChannel = z.strictObject({
  id: zId,
  kind: zHrChatChannelKind,
  label: z.string(),
  enabled: z.boolean(),
  savedBy: zId,
  messengerChannelId: zId.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrChatChannel = z.infer<typeof zHrChatChannel>;

export const zHrChatDeliveryView = z.strictObject({
  id: zId,
  channelId: zId,
  kind: z.string(),
  status: zHrChatDeliveryStatus,
  attempts: z.number().int().min(0),
  httpStatus: z.number().int().nullable(),
  lastErrorCode: z.string().nullable(),
  createdAt: z.string(),
  sentAt: z.string().nullable(),
});
export type HrChatDeliveryView = z.infer<typeof zHrChatDeliveryView>;

export const zHrChatChannelListResult = z.strictObject({
  channels: z.array(zHrChatChannel),
  deliveries: z.array(zHrChatDeliveryView),
});
export type HrChatChannelListResult = z.infer<typeof zHrChatChannelListResult>;

export const zHrChatSaveTelegram = z.strictObject({
  kind: z.literal('telegram'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  botToken: z.string().trim().min(10).max(200),
  chatId: z.string().trim().min(1).max(64),
});
export type HrChatSaveTelegram = z.infer<typeof zHrChatSaveTelegram>;

export const zHrChatSaveSlack = z.strictObject({
  kind: z.literal('slack'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  webhookUrl: z.string().trim().min(10).max(1200),
});
export type HrChatSaveSlack = z.infer<typeof zHrChatSaveSlack>;

export const zHrChatSaveZaloOa = z.strictObject({
  kind: z.literal('zalo_oa'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  oaAccessToken: z.string().trim().min(10).max(1024),
  oaId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
});
export type HrChatSaveZaloOa = z.infer<typeof zHrChatSaveZaloOa>;

export const zHrChatSaveLudyMessenger = z.strictObject({
  kind: z.literal('ludy_messenger'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  messengerChannelId: zId,
});
export type HrChatSaveLudyMessenger = z.infer<typeof zHrChatSaveLudyMessenger>;

export const zHrChatSaveInput = z.discriminatedUnion('kind', [
  zHrChatSaveTelegram,
  zHrChatSaveSlack,
  zHrChatSaveZaloOa,
  zHrChatSaveLudyMessenger,
]);
export type HrChatSaveInput = z.infer<typeof zHrChatSaveInput>;

export const zHrChatChannelToggle = z.strictObject({
  channelId: zId,
  enabled: z.boolean(),
});
export type HrChatChannelToggle = z.infer<typeof zHrChatChannelToggle>;

export const zHrChatChannelRemove = z.strictObject({
  channelId: zId,
});
export type HrChatChannelRemove = z.infer<typeof zHrChatChannelRemove>;

export const zHrChatTestInput = z.strictObject({
  channelId: zId,
});
export type HrChatTestInput = z.infer<typeof zHrChatTestInput>;

export const zHrChatTestResult = z.strictObject({
  ok: z.boolean(),
  deliveryId: zId.nullable(),
  status: zHrChatDeliveryStatus.nullable(),
  message: z.string(),
});
export type HrChatTestResult = z.infer<typeof zHrChatTestResult>;

export const zHrSelfChatChannelOption = z.strictObject({
  id: zId,
  label: z.string(),
  kind: zHrSelfChatLinkKind,
});
export type HrSelfChatChannelOption = z.infer<typeof zHrSelfChatChannelOption>;

export const zHrSelfChatLinkView = z.strictObject({
  id: zId,
  channelId: zId,
  kind: zHrSelfChatLinkKind,
  externalChatId: z.string(),
  consentGivenAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type HrSelfChatLinkView = z.infer<typeof zHrSelfChatLinkView>;

export const zHrSelfChatLinkState = z.strictObject({
  linkedEmployee: z.boolean(),
  channels: z.array(zHrSelfChatChannelOption),
  activeLink: zHrSelfChatLinkView.nullable(),
});
export type HrSelfChatLinkState = z.infer<typeof zHrSelfChatLinkState>;

export const zHrSelfChatLinkSave = z.strictObject({
  channelId: zId,
  externalChatId: z.string().trim().min(5).max(64).regex(/^-?[A-Za-z0-9_-]+$/),
  consentAccepted: z.literal(true),
});
export type HrSelfChatLinkSave = z.infer<typeof zHrSelfChatLinkSave>;

export const zHrSelfChatLinkRevoke = z.strictObject({
  channelId: zId.optional(),
});
export type HrSelfChatLinkRevoke = z.infer<typeof zHrSelfChatLinkRevoke>;

export const zHrChatEmpty = z.strictObject({});

export const zHrChatChannelSaveCommand = z.discriminatedUnion('kind', [
  z.strictObject({
    id: zId,
    kind: z.enum(['telegram', 'slack', 'zalo_oa']),
    label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
    keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
    envelope: z.string().min(1).max(8192),
  }),
  z.strictObject({
    id: zId,
    kind: z.literal('ludy_messenger'),
    label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
    messengerChannelId: zId,
  }),
]);

export const zHrChatEnqueueInput = z.strictObject({
  channelId: zId,
  recipientUserId: zId.nullable().optional(),
  kind: z.string().trim().min(1).max(64),
  dedupeKey: z.string().trim().min(1).max(200),
  deepLinkPath: z.string().trim().refine(isValidHrDeepLinkPath, {
    message: 'Duong dan thong bao HR khong hop le',
  }),
  summaryMeta: z.record(z.string(), z.unknown()).optional(),
});

export const zHrChatTargetQuery = z.strictObject({
  channelId: zId,
});

export const zHrChatResealCommand = z.strictObject({
  channelId: zId,
  fromKeyId: z.string().min(1).max(64),
  fromSha256: z.string().regex(/^[0-9a-f]{64}$/),
  keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  envelope: z.string().min(1).max(8192),
});

export const zHrChatDeliveryRef = z.strictObject({
  id: zId,
});

export const zHrChatDeliveryRecordCommand = z.strictObject({
  id: zId,
  outcome: z.enum(['begin', 'sent', 'failed', 'ambiguous', 'skipped', 'expired']),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  code: z.string().regex(/^[A-Z0-9_]{1,64}$/).nullable(),
  nextAttemptAt: z.string().nullable().optional(),
});

export interface HrChatDeliveryContextRow {
  id: string;
  channelId: string;
  channelKind: HrChatChannelKind;
  channelEnabled: boolean;
  channelStanding: boolean;
  recipientUserId: string | null;
  recipientChatId: string | null;
  recipientConsented: boolean;
  kind: string;
  deepLinkPath: string;
  summaryMeta: Record<string, unknown>;
  status: HrChatDeliveryStatus;
  attempts: number;
  messengerChannelId: string | null;
}

export const zHrPayslipChatNotifyInput = z.strictObject({
  runId: zId,
});
export type HrPayslipChatNotifyInput = z.infer<typeof zHrPayslipChatNotifyInput>;

export const zHrPayslipChatStatusResult = z.strictObject({
  runId: zId,
  month: z.string(),
  runStatus: z.string(),
  enabledTelegramChannelsCount: z.number().int().min(0),
  eligibleEmployeesCount: z.number().int().min(0),
  optedInCount: z.number().int().min(0),
  notifiedCount: z.number().int().min(0),
});
export type HrPayslipChatStatusResult = z.infer<typeof zHrPayslipChatStatusResult>;

export const zHrPayslipChatNotifyResult = z.strictObject({
  runId: zId,
  month: z.string(),
  enabledTelegramChannelsCount: z.number().int().min(0),
  queuedCount: z.number().int().min(0),
  deduplicatedCount: z.number().int().min(0),
  skippedNoOptInCount: z.number().int().min(0),
});
export type HrPayslipChatNotifyResult = z.infer<typeof zHrPayslipChatNotifyResult>;

export const zHrChatRemindersTrigger = z.strictObject({
  atIso: z.string().datetime({ offset: true }).optional(),
  workweek: z.enum(['mon_fri', 'mon_sat', 'all_days']).optional(),
});
export type HrChatRemindersTrigger = z.infer<typeof zHrChatRemindersTrigger>;

export const zHrChatRemindersResult = z.strictObject({
  dryRun: z.boolean(),
  evaluatedAt: z.string(),
  dateVn: z.string(),
  quietHours: z.boolean(),
  workday: z.boolean(),
  attendanceCandidates: z.number().int().min(0),
  attendanceQueued: z.number().int().min(0),
  approvalDigestCandidates: z.number().int().min(0),
  approvalDigestQueued: z.number().int().min(0),
  deduplicated: z.number().int().min(0),
  skippedNoChannel: z.number().int().min(0),
});
export type HrChatRemindersResult = z.infer<typeof zHrChatRemindersResult>;
