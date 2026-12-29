// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): Visual Onboarding Day 1-90 & Exit Checklist Journey contracts.
// Closed catalogs and deterministic starter templates (100% functional with AI off).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_JOURNEY_KINDS = ['onboarding', 'exit'] as const;
export type HrJourneyKind = (typeof HR_JOURNEY_KINDS)[number];

export const HR_JOURNEY_ONBOARDING_MILESTONES = ['day_1', 'day_30', 'day_60', 'day_90'] as const;
export const HR_JOURNEY_MILESTONES = ['day_1', 'day_30', 'day_60', 'day_90', 'exit'] as const;
export type HrJourneyMilestone = (typeof HR_JOURNEY_MILESTONES)[number];

export const HR_JOURNEY_CATEGORIES = [
  'paperwork',
  'access_it',
  'equipment',
  'orientation',
  'training',
  'compliance',
  'feedback',
  'goals',
  'knowledge_transfer',
  'final_pay',
  'offboarding_admin',
] as const;
export type HrJourneyCategory = (typeof HR_JOURNEY_CATEGORIES)[number];

export const HR_JOURNEY_OWNER_ROLES = ['hr', 'manager', 'it', 'employee', 'finance'] as const;
export type HrJourneyOwnerRole = (typeof HR_JOURNEY_OWNER_ROLES)[number];

export const HR_JOURNEY_STATUSES = ['pending', 'completed'] as const;
export type HrJourneyStatus = (typeof HR_JOURNEY_STATUSES)[number];

export const HR_JOURNEY_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed', 'no_data'] as const;
export type HrJourneyAiState = (typeof HR_JOURNEY_AI_STATES)[number];

export interface HrJourneyTemplateEntry {
  templateKey: string;
  journeyKind: HrJourneyKind;
  milestone: HrJourneyMilestone;
  category: HrJourneyCategory;
  ownerRole: HrJourneyOwnerRole;
  isSensitive: boolean;
  offsetDays: number;
  sortOrder: number;
  titleVi: string;
  titleEn: string;
  descriptionVi: string;
  descriptionEn: string;
}

export const HR_JOURNEY_CLOSED_CATALOG: readonly HrJourneyTemplateEntry[] = [
  {
    templateKey: 'onb_d1_paperwork_contract',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'paperwork',
    ownerRole: 'hr',
    isSensitive: false,
    offsetDays: 0,
    sortOrder: 10,
    titleVi: 'Thu thập hợp đồng đã ký và hồ sơ nhân sự',
    titleEn: 'Collect signed contract and employee file',
    descriptionVi: 'Kiểm tra bản ký hợp đồng, giấy tờ tùy thân và thông tin liên hệ khẩn cấp.',
    descriptionEn: 'Verify signed contract, ID documents, and emergency contact details.',
  },
  {
    templateKey: 'onb_d1_access_accounts',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'access_it',
    ownerRole: 'it',
    isSensitive: false,
    offsetDays: 0,
    sortOrder: 20,
    titleVi: 'Cấp tài khoản email, workspace và kênh chat nội bộ',
    titleEn: 'Provision email, workspace, and internal chat access',
    descriptionVi: 'Kích hoạt tài khoản đúng vai trò và kiểm tra đăng nhập bảo mật hai lớp.',
    descriptionEn: 'Activate role-scoped accounts and confirm two-factor authentication.',
  },
  {
    templateKey: 'onb_d1_equipment_handover',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'equipment',
    ownerRole: 'it',
    isSensitive: false,
    offsetDays: 0,
    sortOrder: 30,
    titleVi: 'Bàn giao máy tính, thẻ ra vào và công cụ làm việc',
    titleEn: 'Hand over laptop, badge, and work tools',
    descriptionVi: 'Ghi nhận biên bản bàn giao thiết bị để theo dõi khi cần thu hồi.',
    descriptionEn: 'Record asset handover details for lifecycle tracking.',
  },
  {
    templateKey: 'onb_d1_orientation_welcome',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'orientation',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 1,
    sortOrder: 40,
    titleVi: 'Chào đón đội ngũ và giới thiệu quy trình làm việc',
    titleEn: 'Team welcome and workplace orientation',
    descriptionVi: 'Giới thiệu đồng nghiệp, người hướng dẫn và lịch họp đầu tiên.',
    descriptionEn: 'Introduce teammates, onboarding buddy, and first week schedule.',
  },
  {
    templateKey: 'onb_d1_compliance_handbook',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'compliance',
    ownerRole: 'employee',
    isSensitive: false,
    offsetDays: 3,
    sortOrder: 50,
    titleVi: 'Xác nhận nội quy lao động và quy định bảo mật',
    titleEn: 'Acknowledge handbook and security policy',
    descriptionVi: 'Đọc và xác nhận sổ tay nhân viên, quy tắc bảo mật dữ liệu công ty.',
    descriptionEn: 'Review and confirm employee handbook and data security guidelines.',
  },
  {
    templateKey: 'onb_d30_training_basics',
    journeyKind: 'onboarding',
    milestone: 'day_30',
    category: 'training',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 30,
    sortOrder: 60,
    titleVi: 'Hoàn thành đào tạo nghiệp vụ cơ bản',
    titleEn: 'Complete core role and workflow training',
    descriptionVi: 'Hoàn tất tài liệu hướng dẫn và bài thực hành quy trình chính.',
    descriptionEn: 'Finish core SOP reading and guided workflow walkthroughs.',
  },
  {
    templateKey: 'onb_d30_goals_probation',
    journeyKind: 'onboarding',
    milestone: 'day_30',
    category: 'goals',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 30,
    sortOrder: 70,
    titleVi: 'Thống nhất mục tiêu 30/60/90 ngày',
    titleEn: 'Align 30/60/90-day goals',
    descriptionVi: 'Xác định tiêu chí đánh giá rõ ràng cho giai đoạn đầu nhận việc.',
    descriptionEn: 'Define measurable expectations for the initial onboarding period.',
  },
  {
    templateKey: 'onb_d30_feedback_checkin',
    journeyKind: 'onboarding',
    milestone: 'day_30',
    category: 'feedback',
    ownerRole: 'hr',
    isSensitive: false,
    offsetDays: 30,
    sortOrder: 80,
    titleVi: 'Trao đổi nhanh mốc 30 ngày giữa HR và nhân viên',
    titleEn: 'Hold Day-30 HR check-in',
    descriptionVi: 'Thu thập phản hồi hòa nhập, khó khăn và hỗ trợ cần thiết.',
    descriptionEn: 'Gather feedback on ramp-up progress and early blockers.',
  },
  {
    templateKey: 'onb_d60_feedback_review',
    journeyKind: 'onboarding',
    milestone: 'day_60',
    category: 'feedback',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 60,
    sortOrder: 90,
    titleVi: 'Đánh giá tiến độ giữa kỳ mốc 60 ngày',
    titleEn: 'Mid-journey Day-60 progress review',
    descriptionVi: 'Rà soát kết quả công việc, kỹ năng còn thiếu và điều chỉnh mục tiêu.',
    descriptionEn: 'Review early outcomes, skill gaps, and adjust coaching focus.',
  },
  {
    templateKey: 'onb_d60_docs',
    journeyKind: 'onboarding',
    milestone: 'day_60',
    category: 'compliance',
    ownerRole: 'hr',
    isSensitive: true,
    offsetDays: 60,
    sortOrder: 100,
    titleVi: 'Rà soát hồ sơ thuế, ngân hàng và bảo hiểm',
    titleEn: 'Verify tax, bank, and insurance records',
    descriptionVi: 'Kiểm tra đầy đủ chứng từ phục vụ tính lương và kê khai theo quy định.',
    descriptionEn: 'Confirm payroll-critical tax, payout, and social insurance records.',
  },
  {
    templateKey: 'onb_d90_goals_outcome',
    journeyKind: 'onboarding',
    milestone: 'day_90',
    category: 'goals',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 90,
    sortOrder: 110,
    titleVi: 'Tổng kết kết quả mục tiêu mốc 90 ngày',
    titleEn: 'Complete Day-90 goal outcome review',
    descriptionVi: 'Đánh giá mức độ đạt mục tiêu 90 ngày và đề xuất lộ trình tiếp theo.',
    descriptionEn: 'Evaluate Day-90 goal attainment and recommend next development steps.',
  },
  {
    templateKey: 'onb_d90_paperwork_confirm',
    journeyKind: 'onboarding',
    milestone: 'day_90',
    category: 'paperwork',
    ownerRole: 'hr',
    isSensitive: true,
    offsetDays: 90,
    sortOrder: 120,
    titleVi: 'Hoàn tất thủ tục xác nhận sau giai đoạn hội nhập',
    titleEn: 'Finalize post-onboarding status confirmation',
    descriptionVi: 'Cập nhật hồ sơ nhân sự và trạng thái hợp đồng sau quyết định của quản lý.',
    descriptionEn: 'Update employee file and contract status following manager approval.',
  },
  {
    templateKey: 'exit_knowledge_handover',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'knowledge_transfer',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 0,
    sortOrder: 10,
    titleVi: 'Bàn giao công việc, tài liệu và đầu mối phụ trách',
    titleEn: 'Transfer active tasks, docs, and contacts',
    descriptionVi: 'Xác nhận người tiếp nhận từng đầu việc và tài liệu đang mở.',
    descriptionEn: 'Confirm successor ownership for open tasks and working docs.',
  },
  {
    templateKey: 'exit_equipment_return',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'equipment',
    ownerRole: 'it',
    isSensitive: false,
    offsetDays: 0,
    sortOrder: 20,
    titleVi: 'Thu hồi máy tính, thẻ ra vào và tài sản công ty',
    titleEn: 'Return laptop, badge, and company assets',
    descriptionVi: 'Đối chiếu danh sách tài sản đã cấp và ký xác nhận thu hồi.',
    descriptionEn: 'Reconcile issued assets and record return confirmation.',
  },
  {
    templateKey: 'exit_access_revoke',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'access_it',
    ownerRole: 'it',
    isSensitive: true,
    offsetDays: 0,
    sortOrder: 30,
    titleVi: 'Thu hồi quyền truy cập email, ứng dụng và dữ liệu nội bộ',
    titleEn: 'Revoke email, app, and internal data access',
    descriptionVi: 'Khóa tài khoản và rà soát token hoặc quyền dùng chung sau ngày nghỉ.',
    descriptionEn: 'Disable accounts and audit shared credentials after the last day.',
  },
  {
    templateKey: 'exit_final_pay_settle',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'final_pay',
    ownerRole: 'finance',
    isSensitive: true,
    offsetDays: 7,
    sortOrder: 40,
    titleVi: 'Đối soát lương cuối kỳ, phép tồn và tạm ứng',
    titleEn: 'Reconcile final pay, unused leave, and advances',
    descriptionVi: 'Kiểm tra bảng công, phép năm còn lại và các khoản cần khấu trừ hoặc chi trả.',
    descriptionEn: 'Verify final attendance, leave balance, advances, and net settlement.',
  },
  {
    templateKey: 'exit_admin_clearance',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'offboarding_admin',
    ownerRole: 'hr',
    isSensitive: true,
    offsetDays: 14,
    sortOrder: 50,
    titleVi: 'Hoàn tất biên bản nghỉ việc và chứng từ bảo hiểm, thuế',
    titleEn: 'Issue exit letter and complete statutory filings',
    descriptionVi: 'Lưu trữ quyết định chấm dứt, chứng từ khấu trừ thuế và hồ sơ báo giảm.',
    descriptionEn: 'Archive termination notice, tax certificates, and insurance filings.',
  },
];

export const HR_JOURNEY_TEMPLATE_KEY_SET: ReadonlySet<string> = new Set(
  HR_JOURNEY_CLOSED_CATALOG.map((entry) => entry.templateKey),
);

export const HR_JOURNEY_CATALOG_BY_KEY: ReadonlyMap<string, HrJourneyTemplateEntry> = new Map(
  HR_JOURNEY_CLOSED_CATALOG.map((entry) => [entry.templateKey, entry]),
);

export const HR_JOURNEY_MILESTONE_BY_KIND: Record<HrJourneyKind, readonly HrJourneyMilestone[]> = {
  onboarding: HR_JOURNEY_ONBOARDING_MILESTONES,
  exit: ['exit'],
};

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const noNul = (value: string): boolean => !value.includes('\0');

export const zHrJourneyIsoDay = z
  .string()
  .regex(ISO_DAY_RE, 'must be YYYY-MM-DD');

export const zHrJourneyTitle = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(noNul, 'no NUL character');

export const zHrJourneyDescription = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .refine(noNul, 'no NUL character');

export const zHrJourneyItemView = z.object({
  id: zId,
  employeeId: zId,
  legalEntityId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  milestone: z.enum(HR_JOURNEY_MILESTONES),
  category: z.enum(HR_JOURNEY_CATEGORIES),
  templateKey: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  ownerRole: z.enum(HR_JOURNEY_OWNER_ROLES),
  assignedUserId: zId.nullable(),
  dueOn: z.string().nullable(),
  isOverdue: z.boolean(),
  status: z.enum(HR_JOURNEY_STATUSES),
  isSensitive: z.boolean(),
  sortOrder: z.number().int(),
  completedAt: z.string().nullable(),
  completedBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrJourneyItemView = z.infer<typeof zHrJourneyItemView>;

export const zHrJourneyMilestoneSummary = z.object({
  milestone: z.enum(HR_JOURNEY_MILESTONES),
  total: z.number().int().min(0),
  completed: z.number().int().min(0),
  overdue: z.number().int().min(0),
});
export type HrJourneyMilestoneSummary = z.infer<typeof zHrJourneyMilestoneSummary>;

export const zHrJourneyListInput = z.strictObject({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS).default('onboarding'),
});
export type HrJourneyListInput = z.input<typeof zHrJourneyListInput>;

export const zHrJourneySelfListInput = z.strictObject({
  journeyKind: z.enum(HR_JOURNEY_KINDS).default('onboarding'),
});
export type HrJourneySelfListInput = z.input<typeof zHrJourneySelfListInput>;

export const zHrJourneyListResult = z.object({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  todayIso: z.string(),
  total: z.number().int().min(0),
  completed: z.number().int().min(0),
  overdue: z.number().int().min(0),
  progressPct: z.number().int().min(0).max(100),
  milestones: z.array(zHrJourneyMilestoneSummary),
  items: z.array(zHrJourneyItemView),
});
export type HrJourneyListResult = z.infer<typeof zHrJourneyListResult>;

export const zHrJourneyCreateFromTemplateInput = z.strictObject({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  anchorDate: zHrJourneyIsoDay.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type HrJourneyCreateFromTemplateInput = z.input<typeof zHrJourneyCreateFromTemplateInput>;

export const zHrJourneyCreateFromTemplateResult = z.object({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  insertedCount: z.number().int().min(0),
  existingCount: z.number().int().min(0),
});
export type HrJourneyCreateFromTemplateResult = z.infer<typeof zHrJourneyCreateFromTemplateResult>;

export const zHrJourneyAddItemInput = z
  .strictObject({
    employeeId: zId,
    journeyKind: z.enum(HR_JOURNEY_KINDS),
    milestone: z.enum(HR_JOURNEY_MILESTONES),
    category: z.enum(HR_JOURNEY_CATEGORIES),
    templateKey: z.string().trim().min(1).max(80).optional(),
    title: zHrJourneyTitle,
    description: zHrJourneyDescription.optional(),
    ownerRole: z.enum(HR_JOURNEY_OWNER_ROLES).default('hr'),
    assignedUserId: zId.optional(),
    dueOn: zHrJourneyIsoDay.optional(),
    isSensitive: z.boolean().default(false),
    sortOrder: z.number().int().min(0).max(10000).default(500),
  })
  .refine(
    (v) =>
      (v.journeyKind === 'onboarding' && v.milestone !== 'exit') ||
      (v.journeyKind === 'exit' && v.milestone === 'exit'),
    {
      message: 'milestone must match journeyKind',
      path: ['milestone'],
    },
  );
export type HrJourneyAddItemInput = z.input<typeof zHrJourneyAddItemInput>;

export const zHrJourneyItemRef = z.strictObject({
  itemId: zId,
});
export type HrJourneyItemRef = z.input<typeof zHrJourneyItemRef>;

export const zHrJourneyItemActionResult = z.object({
  itemId: zId,
  status: z.enum(['pending', 'completed', 'removed']),
});
export type HrJourneyItemActionResult = z.infer<typeof zHrJourneyItemActionResult>;

export const zHrJourneyProposalView = z.object({
  templateKey: z.string(),
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  milestone: z.enum(HR_JOURNEY_MILESTONES),
  category: z.enum(HR_JOURNEY_CATEGORIES),
  ownerRole: z.enum(HR_JOURNEY_OWNER_ROLES),
  isSensitive: z.boolean(),
  title: z.string(),
  description: z.string(),
  suggestedOffsetDays: z.number().int(),
  reason: z.string(),
});
export type HrJourneyProposalView = z.infer<typeof zHrJourneyProposalView>;

export const zHrJourneyAiAuditInput = z.strictObject({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS).default('onboarding'),
  language: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrJourneyAiAuditInput = z.input<typeof zHrJourneyAiAuditInput>;

export const zHrJourneyAiAuditRecordInput = z.strictObject({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  aiStatus: z.enum(HR_JOURNEY_AI_STATES),
  totalItems: z.number().int().min(0),
  completedItems: z.number().int().min(0),
  overdueItems: z.number().int().min(0),
  missingCategoryCount: z.number().int().min(0),
  proposedCount: z.number().int().min(0),
});
export type HrJourneyAiAuditRecordInput = z.input<typeof zHrJourneyAiAuditRecordInput>;

export const zHrJourneyAiAuditResult = z.object({
  employeeId: zId,
  journeyKind: z.enum(HR_JOURNEY_KINDS),
  status: z.enum(HR_JOURNEY_AI_STATES),
  usedAi: z.boolean(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
  summary: z.string(),
  deterministicSummary: z.string(),
  overdueCount: z.number().int().min(0),
  missingMilestones: z.array(z.enum(HR_JOURNEY_MILESTONES)),
  missingCategories: z.array(z.enum(HR_JOURNEY_CATEGORIES)),
  proposals: z.array(zHrJourneyProposalView),
});
export type HrJourneyAiAuditResult = z.infer<typeof zHrJourneyAiAuditResult>;
