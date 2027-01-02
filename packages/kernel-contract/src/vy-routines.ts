// SPDX-License-Identifier: AGPL-3.0-only
// Vy Routines & Multi-Agent Orchestration wire contracts, curated starters, and zero-dependency
// timezone-aware cron-next calculator (#13418, Refs #13366; docs/plan/vy-routines.md).
import { z } from 'zod';
import { MAX_BULK_APPROVE, zBulkApproveItems, zId, zLocalDate, zMoney, zProposalStatus, zSignatureStatus } from './schemas.ts';
import { NAMED_COWORKER_KEYS } from './coworkers.ts';

export const VY_ROUTINE_WAKE_TYPE = 'vy.routine_due' as const;

export const VY_ROUTINE_MAX_PER_ORG = 20;
export const VY_ROUTINE_MAX_PLAN_STEPS = 6;
export const VY_ROUTINE_MAX_MCP_STEPS_PER_RUN = 12;
export const VY_ROUTINE_MAX_PROPOSALS_PER_RUN = 25;
export const VY_ROUTINE_MIN_CADENCE_MINUTES = 60;
export const VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS = 1000;

export const VY_ROUTINE_DRAFT_SOURCES = ['ai', 'deterministic'] as const;
export type VyRoutineDraftSource = (typeof VY_ROUTINE_DRAFT_SOURCES)[number];

export const VY_ROUTINE_DRAFT_AI_STATES = ['used', 'off', 'budget', 'busy', 'fallback'] as const;
export type VyRoutineDraftAiState = (typeof VY_ROUTINE_DRAFT_AI_STATES)[number];

export const VY_ROUTINE_DRAFT_APPROVAL_MODES = ['safe_default'] as const;
export type VyRoutineDraftApprovalMode = (typeof VY_ROUTINE_DRAFT_APPROVAL_MODES)[number];

export const VY_ROUTINE_STARTER_KINDS = [
  'morning_executive_brief',
  'weekly_pipeline_stale_deals',
  'weekly_receivables_cash_risk',
  'weekly_content_campaign_pace',
  'weekly_teamwork_blockers',
  'custom',
] as const;
export type VyRoutineStarterKind = (typeof VY_ROUTINE_STARTER_KINDS)[number];

export const VY_ROUTINE_SCHEDULE_KINDS = [
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'custom_cron',
  'manual',
] as const;
export type VyRoutineScheduleKind = (typeof VY_ROUTINE_SCHEDULE_KINDS)[number];

export const VY_ROUTINE_UNHIRED_POLICIES = [
  'deterministic_fallback',
  'skip_step',
  'pause_routine',
] as const;
export type VyRoutineUnhiredPolicy = (typeof VY_ROUTINE_UNHIRED_POLICIES)[number];

export const VY_ROUTINE_STATUSES = [
  'active',
  'paused',
  'halted_permission',
  'halted_kill_switch',
  'archived',
] as const;
export type VyRoutineStatus = (typeof VY_ROUTINE_STATUSES)[number];

export const VY_ROUTINE_HALT_REASONS = [
  'owner_removed',
  'owner_lost_vy_use',
  'owner_role_downgraded',
  'owner_entity_scope_changed',
  'pdpl_erased',
  'kill_switch',
  'coworker_disabled',
  'system_paused',
] as const;
export type VyRoutineHaltReason = (typeof VY_ROUTINE_HALT_REASONS)[number];

export const VY_ROUTINE_RUN_TRIGGER_KINDS = ['scheduled', 'manual_run', 'manual_test'] as const;
export type VyRoutineRunTriggerKind = (typeof VY_ROUTINE_RUN_TRIGGER_KINDS)[number];

export const VY_ROUTINE_RUN_EXECUTION_MODES = [
  'open_core_deterministic',
  'open_core_metered_ai',
  'dos_claw_wake',
] as const;
export type VyRoutineRunExecutionMode = (typeof VY_ROUTINE_RUN_EXECUTION_MODES)[number];

export const VY_ROUTINE_RUN_EXECUTION_OWNERS = ['worker', 'external_mcp'] as const;
export type VyRoutineRunExecutionOwner = (typeof VY_ROUTINE_RUN_EXECUTION_OWNERS)[number];

export const VY_ROUTINE_RUN_SOURCE_SCOPES = ['org', 'member_private'] as const;
export type VyRoutineRunSourceScope = (typeof VY_ROUTINE_RUN_SOURCE_SCOPES)[number];

export const VY_ROUTINE_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'partial',
  'failed',
  'halted',
  'skipped',
] as const;
export type VyRoutineRunStatus = (typeof VY_ROUTINE_RUN_STATUSES)[number];

export const VY_ROUTINE_DELEGATION_STATUSES = [
  'running',
  'waiting_approval',
  'completed',
  'skipped_unhired',
  'failed',
] as const;
export type VyRoutineDelegationStatus = (typeof VY_ROUTINE_DELEGATION_STATUSES)[number];

export const VY_ROUTINE_STEP_COWORKERS = ['gm', 'finance', 'sales', 'marketing', 'analytics'] as const;
export type VyRoutineStepCoworker = (typeof VY_ROUTINE_STEP_COWORKERS)[number];

export const VY_ROUTINE_DOMAIN_READS = [
  'today_summary',
  'today_weekly',
  'finance_overview',
  'finance_receivables',
  'finance_cash_risk',
  'finance_month_close_status',
  'finance_tax_calendar_readiness',
  'crm_sales_week',
  'social_summary',
  'ads_summary',
  'projects_today',
  'signals_open',
  'hr_operations_pulse',
  'sign_ops_pulse',
] as const;
export type VyRoutineDomainReadKey = (typeof VY_ROUTINE_DOMAIN_READS)[number];

export const VY_ROUTINE_ACTION_KINDS = ['none', 'review_task'] as const;
export type VyRoutineActionKind = (typeof VY_ROUTINE_ACTION_KINDS)[number];

export const zVyRoutineStarterKind = z.enum(VY_ROUTINE_STARTER_KINDS);
export const zVyRoutineScheduleKind = z.enum(VY_ROUTINE_SCHEDULE_KINDS);
export const zVyRoutineUnhiredPolicy = z.enum(VY_ROUTINE_UNHIRED_POLICIES);
export const zVyRoutineStatus = z.enum(VY_ROUTINE_STATUSES);
export const zVyRoutineHaltReason = z.enum(VY_ROUTINE_HALT_REASONS);
export const zVyRoutineRunTriggerKind = z.enum(VY_ROUTINE_RUN_TRIGGER_KINDS);
export const zVyRoutineRunExecutionMode = z.enum(VY_ROUTINE_RUN_EXECUTION_MODES);
export const zVyRoutineRunExecutionOwner = z.enum(VY_ROUTINE_RUN_EXECUTION_OWNERS);
export const zVyRoutineRunSourceScope = z.enum(VY_ROUTINE_RUN_SOURCE_SCOPES);
export const zVyRoutineRunStatus = z.enum(VY_ROUTINE_RUN_STATUSES);
export const zVyRoutineDelegationStatus = z.enum(VY_ROUTINE_DELEGATION_STATUSES);
export const zVyRoutineStepCoworker = z.enum(VY_ROUTINE_STEP_COWORKERS);
export const zVyRoutineDomainReadKey = z.enum(VY_ROUTINE_DOMAIN_READS);
export const zVyRoutineActionKind = z.enum(VY_ROUTINE_ACTION_KINDS);

export const zVyRoutinePlanStep = z.object({
  stepKey: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[a-z][a-z0-9_]{0,47}$/),
  coworkerKey: zVyRoutineStepCoworker,
  domainRead: zVyRoutineDomainReadKey,
  actionKind: zVyRoutineActionKind.default('none'),
});
export type VyRoutinePlanStep = z.infer<typeof zVyRoutinePlanStep>;

export const VY_ROUTINE_STARTER_TEMPLATE_KEYS = [
  'morning_executive_brief',
  'weekly_pipeline_stale_deals',
  'weekly_receivables_cash_risk',
  'weekly_content_campaign_pace',
  'weekly_teamwork_blockers',
  'weekly_hr_operations_pulse',
  'weekly_sign_ops_pulse',
  'weekly_tax_calendar_readiness',
  'monthly_finance_close_check',
  'weekly_cash_risk_check',
  'morning_ops_executive_digest',
  'monthly_ops_close_pulse',
  'weekly_compliance_and_contracts_check',
] as const;
export type VyRoutineStarterTemplateKey = (typeof VY_ROUTINE_STARTER_TEMPLATE_KEYS)[number];

export interface VyRoutineStarterDefinition {
  readonly starterKind: VyRoutineStarterTemplateKey;
  /**
   * Persisted `ludy_kernel.vy_routine.starter_kind` value when it differs from the template key
   * (zero-migration starters persist as `'custom'` to keep the DB CHECK constraint unchanged).
   */
  readonly persistedStarterKind?: VyRoutineStarterKind;
  readonly name: string;
  readonly description: string;
  readonly instruction: string;
  readonly scheduleKind: VyRoutineScheduleKind;
  readonly scheduleCron: string;
  readonly coworkerPlan: readonly VyRoutinePlanStep[];
}

export const VY_ROUTINE_STARTERS: readonly VyRoutineStarterDefinition[] = Object.freeze([
  {
    starterKind: 'morning_executive_brief',
    name: 'Tổng hợp đầu ngày cho giám đốc',
    description: 'Vy rà soát công việc ưu tiên, công nợ quá hạn và cơ hội bán hàng mỗi sáng ngày làm việc.',
    instruction: 'Tổng hợp ngắn gọn các đầu việc cần chú ý hôm nay, hóa đơn quá hạn cần thu và cơ hội bán hàng quan trọng.',
    scheduleKind: 'weekdays',
    scheduleCron: '0 8 * * 1-5',
    coworkerPlan: [
      { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
      { stepKey: 'ly_finance', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_pipeline_stale_deals',
    name: 'Rà soát cơ hội bán hàng chững lại',
    description: 'Vy phối hợp Dy kiểm tra cơ hội bán hàng lâu chưa cập nhật vào sáng thứ Hai hàng tuần.',
    instruction: 'Kiểm tra các cơ hội bán hàng đang mở và đề xuất việc rà soát cho đội kinh doanh.',
    scheduleKind: 'weekly',
    scheduleCron: '0 9 * * 1',
    coworkerPlan: [
      { stepKey: 'dy_pipeline', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'review_task' },
      { stepKey: 'vy_signals', coworkerKey: 'gm', domainRead: 'signals_open', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_receivables_cash_risk',
    name: 'Cảnh báo công nợ và dòng tiền tuần',
    description: 'Vy phối hợp Ly tổng hợp công nợ phải thu quá hạn và tình hình sổ sách vào sáng thứ Tư.',
    instruction: 'Rà soát công nợ quá hạn, khoản chờ đối chiếu và nêu rõ 3 mục cần ưu tiên thu hồi trong tuần.',
    scheduleKind: 'weekly',
    scheduleCron: '0 9 * * 3',
    coworkerPlan: [
      { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
      { stepKey: 'ly_overview', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_content_campaign_pace',
    name: 'Theo dõi nhịp nội dung và chiến dịch',
    description: 'Vy phối hợp Uy kiểm tra tiến độ bài đăng và quảng cáo vào sáng thứ Năm hàng tuần.',
    instruction: 'Tổng hợp tiến độ nội dung mạng xã hội và tình trạng chiến dịch quảng cáo trong tuần.',
    scheduleKind: 'weekly',
    scheduleCron: '0 9 * * 4',
    coworkerPlan: [
      { stepKey: 'uy_social', coworkerKey: 'marketing', domainRead: 'social_summary', actionKind: 'none' },
      { stepKey: 'uy_ads', coworkerKey: 'marketing', domainRead: 'ads_summary', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_teamwork_blockers',
    name: 'Rà soát việc chậm tiến độ cuối tuần',
    description: 'Vy tổng hợp các đầu việc dự án quá hạn và điểm nghẽn vào sáng thứ Sáu hàng tuần.',
    instruction: 'Liệt kê các đầu việc chậm tiến độ và đề xuất đầu việc kiểm tra cho quản lý.',
    scheduleKind: 'weekly',
    scheduleCron: '0 9 * * 5',
    coworkerPlan: [
      { stepKey: 'vy_projects', coworkerKey: 'gm', domainRead: 'projects_today', actionKind: 'review_task' },
      { stepKey: 'vy_weekly', coworkerKey: 'gm', domainRead: 'today_weekly', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_hr_operations_pulse',
    persistedStarterKind: 'custom',
    name: 'Nhịp vận hành nhân sự hàng tuần',
    description:
      'Vy tổng hợp số lượng đề xuất chờ duyệt, thử việc và hợp đồng sắp hết hạn cùng bước hành trình chưa xong (chỉ số đếm ẩn danh, riêng tư theo người phụ trách).',
    instruction:
      'Tổng hợp số lượng đề xuất nhân sự chờ duyệt, hồ sơ thử việc và hợp đồng sắp hết hạn trong 30 ngày cùng các bước hội nhập và nghỉ việc còn thiếu hoặc quá hạn. Chỉ trả về số đếm tổng hợp ẩn danh, không nêu tên hay thông tin cá nhân.',
    scheduleKind: 'weekly',
    scheduleCron: '0 8 * * 1',
    coworkerPlan: [
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_sign_ops_pulse',
    persistedStarterKind: 'custom',
    name: 'Nhịp vận hành ký kết hàng tuần',
    description:
      'Vy tổng hợp số hợp đồng sắp đến hạn gia hạn (30 ngày tới), hồ sơ sau niêm phong chờ xử lý, đợt thanh toán quá hạn và hồ sơ đã xem chưa ký quá 48 giờ (chỉ số đếm tổng hợp không mật, loại trừ hợp đồng nhân sự và biên bản họp).',
    instruction:
      'Tổng hợp số hợp đồng sắp đến hạn gia hạn trong 30 ngày, hồ sơ sau niêm phong đang chờ xử lý, đợt thanh toán quá hạn và hồ sơ đã xem chưa ký quá 48 giờ. Chỉ trả về số đếm tổng hợp không mật, loại trừ hợp đồng nhân sự và biên bản họp.',
    scheduleKind: 'weekly',
    scheduleCron: '0 8 * * 1',
    coworkerPlan: [
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_tax_calendar_readiness',
    persistedStarterKind: 'custom',
    name: 'Rà soát sẵn sàng lịch thuế hàng tuần',
    description:
      'Vy phối hợp Ly tổng hợp số lượng nghĩa vụ thuế quá hạn, sắp đến hạn trong 7/14/30 ngày và mục thuế nhà thầu đang mở (GTGT, TNCN, TNDN, FCT) mỗi sáng thứ Hai. Chỉ số đếm tổng hợp không mật, không lưu mật khẩu cổng thuế và không tự nộp tờ khai.',
    instruction:
      'Tổng hợp số lượng nghĩa vụ thuế quá hạn, sắp đến hạn trong 7, 14 và 30 ngày cùng mục thuế nhà thầu đang mở (GTGT, TNCN, TNDN, FCT). Chỉ trả về số đếm tổng hợp không mật, không nêu số tiền hay thông tin cổng thuế.',
    scheduleKind: 'weekly',
    scheduleCron: '0 8 * * 1',
    coworkerPlan: [
      { stepKey: 'ly_tax_calendar', coworkerKey: 'finance', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'monthly_finance_close_check',
    persistedStarterKind: 'custom',
    name: 'Kiểm tra trạng thái chốt sổ đầu tháng',
    description:
      'Vy phối hợp Ly rà soát nhanh 5 nhóm chốt sổ lõi của tháng trước (đề xuất chờ duyệt, sao kê chưa hạch toán, khóa kho, tờ khai GTGT và khóa kỳ) vào sáng mùng 1 hàng tháng. Không tự ghi sổ hay khóa kỳ.',
    instruction:
      'Kiểm tra trạng thái chốt sổ tháng trước (đề xuất tài chính chờ duyệt, dòng sao kê chưa hạch toán, khóa kho, tờ khai GTGT và khóa kỳ). Chỉ nêu tóm tắt kiểm tra nhanh 5 nhóm lõi và nhắc mở màn hình Chốt sổ cuối tháng để rà soát đủ.',
    scheduleKind: 'monthly',
    scheduleCron: '0 8 1 * *',
    coworkerPlan: [
      { stepKey: 'ly_month_close', coworkerKey: 'finance', domainRead: 'finance_month_close_status', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_cash_risk_check',
    persistedStarterKind: 'custom',
    name: 'Rà soát rủi ro dòng tiền hàng tuần',
    description:
      'Vy phối hợp Ly kiểm tra điểm thấp nhất dòng tiền, số ngày quỹ âm, dòng sao kê chưa hạch toán và khoản chi đã duyệt/ngoại tệ chờ giải ngân vào sáng thứ Ba hàng tuần. Chỉ đọc số liệu, không tự chuyển tiền hay ghi sổ.',
    instruction:
      'Rà soát điểm thấp nhất dòng tiền, số ngày quỹ âm, dòng sao kê chưa hạch toán và các khoản chi đã duyệt/ngoại tệ đang chờ giải ngân. Chỉ trả về số liệu dạng chuỗi thập phân để đọc, không tự chuyển tiền hay ghi sổ.',
    scheduleKind: 'weekly',
    scheduleCron: '0 8 * * 2',
    coworkerPlan: [
      { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'morning_ops_executive_digest',
    persistedStarterKind: 'custom',
    name: 'Tổng hợp vận hành đầu ngày cho chủ doanh nghiệp',
    description:
      'Vy tổng hợp nhanh công việc tài chính, nhịp vận hành nhân sự (chỉ số đếm ẩn danh, riêng tư) và nhịp vận hành ký kết (không mật) mỗi sáng ngày làm việc.',
    instruction:
      'Tổng hợp ngắn gọn đầu ngày từ 3 phân hệ: tài chính (đề xuất chờ duyệt, tệp chứng từ lỗi), nhân sự (số đếm ẩn danh đề xuất chờ duyệt, thử việc/hợp đồng sắp hết hạn trong 30 ngày, hành trình chưa xong - không nêu tên hay thông tin cá nhân) và ký kết (gia hạn 30 ngày, sau niêm phong, đợt thanh toán quá hạn, hồ sơ xem quá 48 giờ - loại trừ hợp đồng nhân sự và biên bản họp). Chỉ đọc số liệu, không tạo công việc hay tự duyệt.',
    scheduleKind: 'weekdays',
    scheduleCron: '0 8 * * 1-5',
    coworkerPlan: [
      { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'monthly_ops_close_pulse',
    persistedStarterKind: 'custom',
    name: 'Tổng hợp chốt sổ vận hành đầu tháng',
    description:
      'Vy tổng hợp nhanh 5 nhóm chốt sổ kế toán lõi tháng trước, nhịp vận hành nhân sự (chỉ số đếm ẩn danh, riêng tư) và nhịp vận hành ký kết (không mật) vào sáng mùng 1 hàng tháng. Chỉ đọc, không tự ghi sổ hay khóa kỳ.',
    instruction:
      'Tổng hợp ngắn gọn đầu tháng từ 3 phân hệ: chốt sổ kế toán tháng trước (5 nhóm lõi: đề xuất chờ duyệt, sao kê chưa hạch toán, khóa kho, tờ khai GTGT, khóa kỳ - nhắc mở màn hình Chốt sổ để rà đủ), nhân sự (số đếm ẩn danh đề xuất chờ duyệt, thử việc/hợp đồng sắp hết hạn trong 30 ngày, hành trình chưa xong - không nêu tên hay thông tin cá nhân) và ký kết (gia hạn 30 ngày, sau niêm phong, đợt thanh toán quá hạn, hồ sơ xem quá 48 giờ - loại trừ hợp đồng nhân sự và biên bản họp). Chỉ đọc số liệu, không tự ghi sổ, không khóa kỳ, không tạo công việc hay tự duyệt.',
    scheduleKind: 'monthly',
    scheduleCron: '0 8 1 * *',
    coworkerPlan: [
      { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ],
  },
  {
    starterKind: 'weekly_compliance_and_contracts_check',
    persistedStarterKind: 'custom',
    name: 'Kiểm tra tuân thủ thuế, nhân sự và hợp đồng hàng tuần',
    description:
      'Vy tổng hợp nhanh sẵn sàng lịch thuế (GTGT, TNCN, TNDN, FCT), nhịp vận hành nhân sự (chỉ số đếm ẩn danh, riêng tư) và nhịp vận hành ký kết (không mật) sáng thứ Hai hàng tuần. Chỉ đọc, không tự nộp tờ khai hay tạo việc.',
    instruction:
      'Tổng hợp ngắn gọn đầu tuần từ 3 phân hệ: lịch thuế (số mục quá hạn, sắp đến hạn trong 7/14/30 ngày, thuế nhà thầu đang mở - không lưu mật khẩu cổng thuế, không tự nộp tờ khai), nhân sự (số đếm ẩn danh đề xuất chờ duyệt, thử việc/hợp đồng sắp hết hạn trong 30 ngày, hành trình chưa xong - không nêu tên hay thông tin cá nhân) và ký kết (gia hạn 30 ngày, sau niêm phong, đợt thanh toán quá hạn, hồ sơ xem quá 48 giờ - loại trừ hợp đồng nhân sự và biên bản họp). Chỉ đọc số liệu, không tạo công việc, không tự duyệt hay ghi sổ.',
    scheduleKind: 'weekly',
    scheduleCron: '30 8 * * 1',
    coworkerPlan: [
      { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ],
  },
]);

export const zVyRoutineCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(''),
  instruction: z.string().trim().min(1).max(4000),
  starterKind: zVyRoutineStarterKind.nullable().optional(),
  legalEntityId: zId.nullable().optional(),
  scheduleKind: zVyRoutineScheduleKind,
  scheduleCron: z.string().trim().min(9).max(64).nullable().optional(),
  timezone: z.string().trim().min(1).max(64).default('Asia/Ho_Chi_Minh'),
  coworkerPlan: z.array(zVyRoutinePlanStep).max(VY_ROUTINE_MAX_PLAN_STEPS).default([]),
  unhiredPolicy: zVyRoutineUnhiredPolicy.default('deterministic_fallback'),
  maxProposalsPerRun: z.number().int().min(1).max(VY_ROUTINE_MAX_PROPOSALS_PER_RUN).default(15),
  startPaused: z.boolean().optional(),
});
export type VyRoutineCreateInput = z.infer<typeof zVyRoutineCreateInput>;

export const zVyRoutineUpdateInput = z.object({
  routineId: zId,
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  instruction: z.string().trim().min(1).max(4000).optional(),
  scheduleKind: zVyRoutineScheduleKind.optional(),
  scheduleCron: z.string().trim().min(9).max(64).nullable().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  coworkerPlan: z.array(zVyRoutinePlanStep).max(VY_ROUTINE_MAX_PLAN_STEPS).optional(),
  unhiredPolicy: zVyRoutineUnhiredPolicy.optional(),
  maxProposalsPerRun: z.number().int().min(1).max(VY_ROUTINE_MAX_PROPOSALS_PER_RUN).optional(),
});
export type VyRoutineUpdateInput = z.infer<typeof zVyRoutineUpdateInput>;

export const zVyRoutineIdInput = z.object({
  routineId: zId,
});
export type VyRoutineIdInput = z.infer<typeof zVyRoutineIdInput>;

export const zVyRoutineEnableInput = z.object({
  routineId: zId,
  ownerUserId: zId.optional(),
});
export type VyRoutineEnableInput = z.infer<typeof zVyRoutineEnableInput>;

export const zVyRoutineRunNowInput = z.object({
  routineId: zId,
  dryRun: z.boolean().optional(),
});
export type VyRoutineRunNowInput = z.infer<typeof zVyRoutineRunNowInput>;

export const zVyRoutineListInput = z.object({
  status: zVyRoutineStatus.optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type VyRoutineListInput = z.infer<typeof zVyRoutineListInput>;

export const zVyRoutineRunsListInput = z.object({
  routineId: zId.optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type VyRoutineRunsListInput = z.infer<typeof zVyRoutineRunsListInput>;

export const zVyRoutineRunDetailInput = z.object({
  runId: zId,
});
export type VyRoutineRunDetailInput = z.infer<typeof zVyRoutineRunDetailInput>;

export const zVyRoutineView = z.object({
  id: zId,
  ownerUserId: zId.nullable(),
  legalEntityId: zId.nullable(),
  name: z.string(),
  description: z.string(),
  instruction: z.string(),
  starterKind: zVyRoutineStarterKind.nullable(),
  scheduleKind: zVyRoutineScheduleKind,
  scheduleCron: z.string().nullable(),
  timezone: z.string(),
  coworkerPlan: z.array(zVyRoutinePlanStep),
  unhiredPolicy: zVyRoutineUnhiredPolicy,
  maxProposalsPerRun: z.number().int(),
  status: zVyRoutineStatus,
  haltReason: zVyRoutineHaltReason.nullable(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: zVyRoutineRunStatus.nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type VyRoutineView = z.infer<typeof zVyRoutineView>;

export const zVyRoutineRunView = z.object({
  id: zId,
  routineId: zId,
  routineName: z.string().nullable().optional(),
  ownerUserId: zId.nullable(),
  triggerKind: zVyRoutineRunTriggerKind,
  triggeredByUserId: zId.nullable(),
  scheduledFor: z.string(),
  executionMode: zVyRoutineRunExecutionMode,
  executionOwner: zVyRoutineRunExecutionOwner,
  sourceScope: zVyRoutineRunSourceScope,
  privateRead: z.boolean(),
  status: zVyRoutineRunStatus,
  attemptCount: z.number().int(),
  leaseExpiresAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  wakeDeadlineAt: z.string().nullable(),
  tainted: z.boolean(),
  summary: z.string().nullable(),
  deterministicCounts: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])),
  aiRunId: zId.nullable(),
  aiTokensUsed: z.number().int(),
  // Decimal integer micro-USD string on the wire (never raw JS floating-point money).
  aiCostMicrousd: z.string().regex(/^\d+$/),
  linkedTaskId: zId.nullable(),
  externalGrantId: zId.nullable().optional(),
  externalWakeDeliveryId: zId.nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type VyRoutineRunView = z.infer<typeof zVyRoutineRunView>;

export const zVyRoutineRunProposalLink = z.object({
  id: zId,
  routineRunId: zId,
  proposalId: zId,
  stepId: zId.nullable(),
  coworkerKey: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']),
  createdAt: z.string(),
});
export type VyRoutineRunProposalLink = z.infer<typeof zVyRoutineRunProposalLink>;

export const zVyRoutineRunDetailView = z.object({
  run: zVyRoutineRunView,
  proposals: z.array(zVyRoutineRunProposalLink),
});
export type VyRoutineRunDetailView = z.infer<typeof zVyRoutineRunDetailView>;

export const zVyRoutineDraftParseInput = z.object({
  prompt: z.string().trim().min(1).max(VY_ROUTINE_DRAFT_PROMPT_MAX_CHARS),
  timezone: z.string().trim().min(1).max(64).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type VyRoutineDraftParseInput = z.infer<typeof zVyRoutineDraftParseInput>;

export const zVyRoutineDraftParseResult = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500),
  scheduleKind: zVyRoutineScheduleKind,
  cronExpr: z.string().trim().min(9).max(64).nullable(),
  scheduleSummary: z.string().trim().min(1).max(180),
  timezone: z.string().trim().min(1).max(64),
  coworkers: z.array(zVyRoutineStepCoworker).min(1).max(VY_ROUTINE_MAX_PLAN_STEPS),
  coworkerPlan: z.array(zVyRoutinePlanStep).min(1).max(VY_ROUTINE_MAX_PLAN_STEPS),
  goalPrompt: z.string().trim().min(1).max(4000),
  approvalMode: z.enum(VY_ROUTINE_DRAFT_APPROVAL_MODES),
  unhiredPolicy: zVyRoutineUnhiredPolicy,
  maxProposalsPerRun: z.number().int().min(1).max(VY_ROUTINE_MAX_PROPOSALS_PER_RUN),
  source: z.enum(VY_ROUTINE_DRAFT_SOURCES),
  aiState: z.enum(VY_ROUTINE_DRAFT_AI_STATES),
  tainted: z.literal(true),
});
export type VyRoutineDraftParseResult = z.infer<typeof zVyRoutineDraftParseResult>;

// ---------------------------------------------------------------------------
// Zero-dependency IANA timezone & cron-next calculator (min cadence >= 60 min)
// ---------------------------------------------------------------------------

interface ParsedCron {
  minute: number;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWild: boolean;
  dowWild: boolean;
}

const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function parseCronField(field: string, min: number, max: number, normalizeSevenToZero = false): Set<number> | null {
  const out = new Set<number>();
  const parts = field.split(',');
  if (parts.length === 0 || parts.length > 24) return null;
  for (const part of parts) {
    if (!part) return null;
    const stepParts = part.split('/');
    if (stepParts.length > 2) return null;
    const rangeExpr = stepParts[0]!;
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;

    let start: number;
    let end: number;
    if (rangeExpr === '*') {
      start = min;
      end = max;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) return null;
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangeExpr)) return null;
      start = Number(rangeExpr);
      end = stepParts.length === 2 ? max : start;
      if (start < min || start > max) return null;
    }

    for (let v = start; v <= end; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  return out.size > 0 ? out : null;
}

export function parseRoutineCron(cron: string): ParsedCron | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts as [string, string, string, string, string];
  // Enforce >= 60-minute cadence: minute field must be a single exact minute 0..59 (no *, steps, lists, or ranges).
  if (!/^\d{1,2}$/.test(minExpr)) return null;
  const minute = Number(minExpr);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  const hours = parseCronField(hourExpr, 0, 23);
  const daysOfMonth = parseCronField(domExpr, 1, 31);
  const months = parseCronField(monthExpr, 1, 12);
  const daysOfWeek = parseCronField(dowExpr, 0, 7, true);
  if (!hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return {
    minute,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWild: domExpr === '*',
    dowWild: dowExpr === '*',
  };
}

export function validateRoutineSchedule(
  scheduleKind: VyRoutineScheduleKind,
  scheduleCron: string | null | undefined,
  timezone: string,
): { ok: true; normalizedCron: string | null } | { ok: false; message: string } {
  if (!isValidIanaTimezone(timezone)) {
    return { ok: false, message: 'Múi giờ không hợp lệ (cần mã múi giờ IANA, ví dụ Asia/Ho_Chi_Minh)' };
  }
  if (scheduleKind === 'manual') {
    if (scheduleCron !== null && scheduleCron !== undefined && scheduleCron.trim() !== '') {
      return { ok: false, message: 'Lịch chạy thủ công không được đặt biểu thức cron' };
    }
    return { ok: true, normalizedCron: null };
  }
  const normalized = (scheduleCron ?? '').trim().replace(/\s+/g, ' ');
  if (normalized.length < 9 || normalized.length > 64) {
    return { ok: false, message: 'Biểu thức lịch chạy cron không hợp lệ' };
  }
  const parsed = parseRoutineCron(normalized);
  if (!parsed) {
    return {
      ok: false,
      message: 'Lịch chạy cron phải có 5 trường chuẩn và tần suất tối thiểu mỗi 60 phút (phút là một số nguyên 0-59)',
    };
  }
  return { ok: true, normalizedCron: normalized };
}

function zonedDateParts(date: Date, formatter: Intl.DateTimeFormat): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
} {
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') dow = WEEKDAY_SHORT_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

/**
 * Computes the next strictly future UTC Date matching `scheduleCron` in `timezone`.
 * Steps hour-by-hour once aligned to `parsed.minute`, scanning up to 370 days (~8880 iterations max, < 5ms).
 */
export function computeNextRoutineRunAt(
  scheduleKind: VyRoutineScheduleKind,
  scheduleCron: string | null | undefined,
  timezone: string,
  from: Date = new Date(),
): Date | null {
  if (scheduleKind === 'manual' || !scheduleCron) return null;
  if (!isValidIanaTimezone(timezone)) return null;
  const parsed = parseRoutineCron(scheduleCron);
  if (!parsed) return null;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });

  // Start at the next whole minute strictly after `from`.
  let candidateMs = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000;

  // Align to the target minute in `timezone` (handles half-hour/quarter-hour offset zones too).
  for (let i = 0; i < 60; i += 1) {
    const p = zonedDateParts(new Date(candidateMs), formatter);
    if (p.minute === parsed.minute) break;
    candidateMs += 60_000;
  }

  // Scan up to 370 days in 1-hour increments (max 8880 checks).
  const maxHours = 370 * 24;
  for (let i = 0; i < maxHours; i += 1) {
    const candidate = new Date(candidateMs);
    const p = zonedDateParts(candidate, formatter);
    if (p.minute !== parsed.minute) {
      // Re-align across unusual DST transitions.
      const diff = (parsed.minute - p.minute + 60) % 60;
      candidateMs += diff * 60_000;
      continue;
    }
    const monthMatch = parsed.months.has(p.month);
    const hourMatch = parsed.hours.has(p.hour);
    const domMatch = parsed.daysOfMonth.has(p.day);
    const dowMatch = parsed.daysOfWeek.has(p.dow);
    const dayMatch = parsed.domWild && parsed.dowWild
      ? true
      : parsed.domWild
        ? dowMatch
        : parsed.dowWild
          ? domMatch
          : domMatch || dowMatch;

    if (monthMatch && hourMatch && dayMatch) {
      return candidate;
    }
    candidateMs += 3_600_000;
  }
  return null;
}

export function formatRoutineScheduledOn(date: Date, timezone: string): string {
  const tz = isValidIanaTimezone(timezone) ? timezone : 'Asia/Ho_Chi_Minh';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------------------
// Slice 2 (#13531, Refs #13366): Coworker Readiness & Routine Batch Approval
// ---------------------------------------------------------------------------

export const COWORKER_READINESS_STATES = [
  'active_ready',
  'provisioning',
  'unhired',
  'billing_disabled',
  'kill_switched',
  'app_disabled',
] as const;
export type CoworkerReadinessState = (typeof COWORKER_READINESS_STATES)[number];
export const zCoworkerReadinessState = z.enum(COWORKER_READINESS_STATES);

export const zCoworkerReadinessItem = z.object({
  coworkerKey: z.enum(NAMED_COWORKER_KEYS),
  displayName: z.string().min(1).max(64),
  state: zCoworkerReadinessState,
  externalAgentProvisioned: z.boolean(),
  externalGrantReady: z.boolean(),
  wakeBound: z.boolean(),
});
export type CoworkerReadinessItem = z.infer<typeof zCoworkerReadinessItem>;

export const zCoworkerReadinessListResult = z.object({
  coworkers: z.array(zCoworkerReadinessItem),
});
export type CoworkerReadinessListResult = z.infer<typeof zCoworkerReadinessListResult>;

export const zVyRoutineRunProposalsInput = z.object({
  runId: zId,
});
export type VyRoutineRunProposalsInput = z.infer<typeof zVyRoutineRunProposalsInput>;

export const zVyRoutineRunProposalItem = z.object({
  id: zId,
  kind: z.string(),
  command: z.string(),
  status: zProposalStatus,
  title: z.string(),
  revision: z.number().int().positive(),
  coworkerKey: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']),
  stepId: zId.nullable(),
  legalEntityId: zId,
  total: zMoney.nullable(),
  currency: z.string().nullable(),
  issueDate: zLocalDate.nullable(),
  sellerName: z.string().nullable(),
  failedChecks: z.number().int().nonnegative(),
  warnChecks: z.number().int().nonnegative(),
  anomalyChecks: z.number().int().nonnegative(),
  signatureStatus: zSignatureStatus.nullable(),
  isSingleApprovalOnly: z.boolean(),
  canApprove: z.boolean(),
  approveRefusalCode: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type VyRoutineRunProposalItem = z.infer<typeof zVyRoutineRunProposalItem>;

export const zVyRoutineRunProposalsResult = z.object({
  runId: zId,
  runStatus: zVyRoutineRunStatus,
  batchEligibleItems: z.array(zVyRoutineRunProposalItem),
  singleReviewItems: z.array(zVyRoutineRunProposalItem),
  decidedItems: z.array(zVyRoutineRunProposalItem),
  requiresStepUp: z.boolean(),
});
export type VyRoutineRunProposalsResult = z.infer<typeof zVyRoutineRunProposalsResult>;

export const zApproveRunBatchInput = z.object({
  runId: zId,
  items: zBulkApproveItems,
  idempotencyKey: zId,
});
export type ApproveRunBatchInput = z.infer<typeof zApproveRunBatchInput>;

export const zApproveRunBatchResultItem = z.discriminatedUnion('outcome', [
  z.object({
    id: zId,
    outcome: z.literal('approved'),
    journalEntryId: zId.optional(),
    documentId: zId.optional(),
    reversedEntryId: zId.optional(),
    voidedDocumentId: zId.optional(),
    voucherId: zId.optional(),
  }),
  z.object({
    id: zId,
    outcome: z.literal('refused'),
    code: z.string(),
    rule: z.string().nullable(),
  }),
]);
export type ApproveRunBatchResultItem = z.infer<typeof zApproveRunBatchResultItem>;

export const zApproveRunBatchResult = z.object({
  runId: zId,
  results: z.array(zApproveRunBatchResultItem),
});
export type ApproveRunBatchResult = z.infer<typeof zApproveRunBatchResult>;

export const zRejectRunBatchItems = z
  .array(z.object({ id: zId, revision: z.number().int().positive() }))
  .min(1)
  .max(MAX_BULK_APPROVE)
  .refine((items) => new Set(items.map((i) => i.id.toLowerCase())).size === items.length, 'each proposal once');

export const zRejectRunBatchInput = z.object({
  runId: zId,
  items: zRejectRunBatchItems,
  reason: z.string().max(500).optional(),
  idempotencyKey: zId,
});
export type RejectRunBatchInput = z.infer<typeof zRejectRunBatchInput>;

export const zRejectRunBatchResultItem = z.discriminatedUnion('outcome', [
  z.object({
    id: zId,
    outcome: z.literal('rejected'),
  }),
  z.object({
    id: zId,
    outcome: z.literal('refused'),
    code: z.string(),
    rule: z.string().nullable(),
  }),
]);
export type RejectRunBatchResultItem = z.infer<typeof zRejectRunBatchResultItem>;

export const zRejectRunBatchResult = z.object({
  runId: zId,
  results: z.array(zRejectRunBatchResultItem),
});
export type RejectRunBatchResult = z.infer<typeof zRejectRunBatchResult>;
