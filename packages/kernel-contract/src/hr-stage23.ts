// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-1, #8478): Contract expiry & Labor Code Art. 20 lifecycle queue,
// VN SME bilingual contract addendum templates, and PDPL-safe link-only chat reminders.
import { z } from 'zod';
import { HR_CONTRACT_TYPES } from './hr.ts';
import { zId } from './schemas.ts';

export const HR_SME_ADDENDUM_TEMPLATE_KEYS = [
  'salary_raise',
  'title_promotion',
  'allowance_adjustment',
  'contract_extension',
] as const;
export type HrSmeAddendumTemplateKey = (typeof HR_SME_ADDENDUM_TEMPLATE_KEYS)[number];

export const zHrSmeAddendumLocalizedContent = z.strictObject({
  title: z.string().trim().min(1).max(160),
  changeSummary: z.string().trim().min(1).max(2000),
  defaultAddendumPrefix: z.string().trim().min(1).max(32),
});
export type HrSmeAddendumLocalizedContent = z.infer<typeof zHrSmeAddendumLocalizedContent>;

export const zHrSmeAddendumTemplate = z.strictObject({
  templateKey: z.enum(HR_SME_ADDENDUM_TEMPLATE_KEYS),
  vi: zHrSmeAddendumLocalizedContent,
  en: zHrSmeAddendumLocalizedContent,
  affectsPayRate: z.boolean(),
  affectsTitle: z.boolean(),
});
export type HrSmeAddendumTemplate = z.infer<typeof zHrSmeAddendumTemplate>;

export const HR_SME_ADDENDUM_TEMPLATES: readonly HrSmeAddendumTemplate[] = [
  {
    templateKey: 'salary_raise',
    vi: {
      title: 'Điều chỉnh tăng lương cơ bản',
      changeSummary:
        'Hai bên thỏa thuận điều chỉnh mức lương cơ bản hàng tháng theo kết quả đánh giá hiệu quả công việc và chính sách lương hiện hành của doanh nghiệp.',
      defaultAddendumPrefix: 'PL-LUONG',
    },
    en: {
      title: 'Base salary adjustment',
      changeSummary:
        'Both parties agree to adjust the monthly base wage in accordance with the performance review outcome and company compensation policy.',
      defaultAddendumPrefix: 'ADD-PAY',
    },
    affectsPayRate: true,
    affectsTitle: false,
  },
  {
    templateKey: 'title_promotion',
    vi: {
      title: 'Thăng chức / Thay đổi chức danh',
      changeSummary:
        'Hai bên thỏa thuận cập nhật chức danh công việc, phạm vi trách nhiệm và tuyến báo cáo công việc theo quyết định bổ nhiệm.',
      defaultAddendumPrefix: 'PL-CHUCDANH',
    },
    en: {
      title: 'Title change / Promotion',
      changeSummary:
        'Both parties agree to update the job title, scope of responsibilities, and reporting line per the appointment decision.',
      defaultAddendumPrefix: 'ADD-ROLE',
    },
    affectsPayRate: false,
    affectsTitle: true,
  },
  {
    templateKey: 'allowance_adjustment',
    vi: {
      title: 'Điều chỉnh phụ cấp hàng tháng',
      changeSummary:
        'Hai bên thỏa thuận điều chỉnh các khoản phụ cấp ăn trưa, đi lại, điện thoại hoặc phụ cấp trách nhiệm áp dụng từ ngày hiệu lực phụ lục.',
      defaultAddendumPrefix: 'PL-PHUCAP',
    },
    en: {
      title: 'Monthly allowance adjustment',
      changeSummary:
        'Both parties agree to update monthly meal, commute, phone, or responsibility allowances effective from the addendum date.',
      defaultAddendumPrefix: 'ADD-ALLOW',
    },
    affectsPayRate: false,
    affectsTitle: false,
  },
  {
    templateKey: 'contract_extension',
    vi: {
      title: 'Gia hạn / Bổ sung điều khoản hợp đồng',
      changeSummary:
        'Hai bên thỏa thuận bổ sung, làm rõ điều khoản về địa điểm làm việc, thời giờ làm việc và quyền lợi liên quan của hợp đồng lao động hiện hành.',
      defaultAddendumPrefix: 'PL-GIAHAN',
    },
    en: {
      title: 'Contract term / Schedule amendment',
      changeSummary:
        'Both parties agree to clarify or supplement workplace, working schedule, and related provisions of the current labor contract.',
      defaultAddendumPrefix: 'ADD-TERM',
    },
    affectsPayRate: false,
    affectsTitle: false,
  },
];

export const zHrSmeAddendumTemplatesAsk = z.strictObject({});
export type HrSmeAddendumTemplatesAsk = z.input<typeof zHrSmeAddendumTemplatesAsk>;

export const zHrSmeAddendumTemplatesResult = z.strictObject({
  templates: z.array(zHrSmeAddendumTemplate),
});
export type HrSmeAddendumTemplatesResult = z.infer<typeof zHrSmeAddendumTemplatesResult>;

export const HR_CONTRACT_LIFECYCLE_MILESTONES = [
  'fixed_term_expired',
  'fixed_term_expiring',
  'addendum_pending',
] as const;
export type HrContractLifecycleMilestone = (typeof HR_CONTRACT_LIFECYCLE_MILESTONES)[number];

export const zHrContractLifecycleQueueQuery = z.strictObject({
  legalEntityId: zId.optional(),
  milestone: z.enum(HR_CONTRACT_LIFECYCLE_MILESTONES).optional(),
  horizonDays: z.number().int().min(1).max(90).default(30),
});
export type HrContractLifecycleQueueQuery = z.input<typeof zHrContractLifecycleQueueQuery>;

export const zHrContractLifecycleQueueItem = z.strictObject({
  employeeId: zId,
  employeeCode: z.string(),
  displayName: z.string(),
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  employmentId: zId,
  contractType: z.enum(HR_CONTRACT_TYPES),
  contractEndOn: z.string().nullable(),
  consecutiveFixedTermCount: z.number().int().nonnegative(),
  mustConvertToIndefinite: z.boolean(),
  milestone: z.enum(HR_CONTRACT_LIFECYCLE_MILESTONES),
  daysDelta: z.number().int(),
  addendumId: zId.nullable(),
  addendumNumber: z.string().nullable(),
  managerUserId: zId.nullable(),
  hasManagerChatOptIn: z.boolean(),
});
export type HrContractLifecycleQueueItem = z.infer<typeof zHrContractLifecycleQueueItem>;

export const zHrContractLifecycleQueueView = z.strictObject({
  totalPending: z.number().int().nonnegative(),
  fixedTermExpiredCount: z.number().int().nonnegative(),
  fixedTermExpiringCount: z.number().int().nonnegative(),
  addendumPendingCount: z.number().int().nonnegative(),
  mustConvertCount: z.number().int().nonnegative(),
  adminChannelReady: z.boolean(),
  items: z.array(zHrContractLifecycleQueueItem),
});
export type HrContractLifecycleQueueView = z.infer<typeof zHrContractLifecycleQueueView>;

export const zHrContractLifecycleRemindersSend = z.strictObject({
  legalEntityId: zId.optional(),
  milestone: z.enum(HR_CONTRACT_LIFECYCLE_MILESTONES).optional(),
  employeeIds: z.array(zId).min(1).max(100).optional(),
  horizonDays: z.number().int().min(1).max(90).default(30),
  dryRun: z.boolean().default(false),
});
export type HrContractLifecycleRemindersSend = z.input<typeof zHrContractLifecycleRemindersSend>;

export const zHrContractLifecycleReminderDispatchItem = z.strictObject({
  employeeId: zId,
  milestone: z.enum(HR_CONTRACT_LIFECYCLE_MILESTONES),
  queuedChannels: z.number().int().nonnegative(),
  deduplicated: z.boolean(),
  skippedNoChannel: z.boolean(),
  skippedRefused: z.boolean().optional(),
  skipCode: z.string().optional(),
});
export type HrContractLifecycleReminderDispatchItem = z.infer<typeof zHrContractLifecycleReminderDispatchItem>;

export const zHrContractLifecycleRemindersResult = z.strictObject({
  dryRun: z.boolean(),
  dateVn: z.string(),
  employeesCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  skippedNoChannelCount: z.number().int().nonnegative(),
  skippedRefusedCount: z.number().int().nonnegative().optional(),
  deferredCount: z.number().int().nonnegative().default(0),
  items: z.array(zHrContractLifecycleReminderDispatchItem),
});
export type HrContractLifecycleRemindersResult = z.infer<typeof zHrContractLifecycleRemindersResult>;
