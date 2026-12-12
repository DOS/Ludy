// SPDX-License-Identifier: AGPL-3.0-only
// Stage 22 (S22-1, #8389): Vietnam SME JD templates, recruiting interview/scorecard/offer follow-up queue,
// and PDPL-safe link-only chat reminders.
import { z } from 'zod';
import {
  HR_CONTRACT_TYPES,
  HR_PAY_FUNCTIONS,
  HR_PROBATION_ROLE_TIERS,
  zHrWage,
} from './hr.ts';
import { HR_CANDIDATE_STAGES } from './hr-recruiting.ts';
import { zId } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });

export const HR_SME_JD_ROLE_KEYS = [
  'accountant',
  'sales_cskh',
  'hr_admin',
  'store_ops',
  'software_engineer',
  'marketing_content',
] as const;
export type HrSmeJdRoleKey = (typeof HR_SME_JD_ROLE_KEYS)[number];

export const zHrSmeJdLocalizedContent = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(8000),
  evaluationCriteria: z.array(z.string().trim().min(1).max(160)).min(3).max(4),
  requiredSkills: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
});
export type HrSmeJdLocalizedContent = z.infer<typeof zHrSmeJdLocalizedContent>;

export const zHrSmeJdTemplate = z.strictObject({
  roleKey: z.enum(HR_SME_JD_ROLE_KEYS),
  vi: zHrSmeJdLocalizedContent,
  en: zHrSmeJdLocalizedContent,
  contractType: z.enum(HR_CONTRACT_TYPES),
  payFunction: z.enum(HR_PAY_FUNCTIONS),
  probationRoleTier: z.enum(HR_PROBATION_ROLE_TIERS),
  suggestedMinWage: zHrWage,
  suggestedMaxWage: zHrWage,
});
export type HrSmeJdTemplate = z.infer<typeof zHrSmeJdTemplate>;

export const HR_SME_JD_TEMPLATES: readonly HrSmeJdTemplate[] = [
  {
    roleKey: 'accountant',
    vi: {
      title: 'Kế toán tổng hợp',
      description: [
        'Mô tả công việc:',
        '- Hạch toán chứng từ thu, chi, công nợ, hóa đơn điện tử và đối chiếu sổ phụ ngân hàng hàng ngày.',
        '- Lập tờ khai thuế GTGT, TNCN, tạm tính TNDN và báo cáo tài chính theo quy định hiện hành.',
        '- Phối hợp tính lương, đối chiếu BHXH và lưu trữ chứng từ kế toán đầy đủ, đúng hạn.',
        '',
        'Yêu cầu ứng viên:',
        '- Tốt nghiệp Đại học chuyên ngành Kế toán / Kiểm toán hoặc tương đương.',
        '- Thành thạo phần mềm kế toán (MISA / Fast), Excel và quy định thuế SME Việt Nam.',
        '- Cẩn thận, trung thực, chủ động trong công việc.',
      ].join('\n'),
      evaluationCriteria: [
        'Nắm vững nghiệp vụ hạch toán và kê khai thuế GTGT/TNCN',
        'Kinh nghiệm sử dụng phần mềm kế toán MISA và Excel',
        'Tính chính xác, cẩn thận khi kiểm tra chứng từ',
        'Khả năng phối hợp và giao tiếp nội bộ',
      ],
      requiredSkills: ['Kế toán tổng hợp', 'MISA', 'Kê khai thuế', 'Excel'],
    },
    en: {
      title: 'General Accountant',
      description: [
        'Key responsibilities:',
        '- Record daily cash, bank, AP/AR vouchers, e-invoices, and bank reconciliations.',
        '- Prepare VAT, PIT, CIT provisional declarations and monthly/annual financial statements.',
        '- Support payroll verification, social insurance reconciliation, and statutory filing.',
        '',
        'Requirements:',
        '- Bachelor degree in Accounting, Finance, or Auditing.',
        '- Hands-on proficiency in Vietnamese accounting software (MISA / Fast), Excel, and tax rules.',
        '- Detail-oriented, reliable, and well organized.',
      ].join('\n'),
      evaluationCriteria: [
        'Accounting bookkeeping and VN VAT/PIT tax compliance',
        'Proficiency with MISA / accounting software and Excel',
        'Accuracy and attention to document controls',
        'Cross-team communication and ownership',
      ],
      requiredSkills: ['General Accounting', 'MISA', 'Tax Filing', 'Excel'],
    },
    contractType: 'fixed_term',
    payFunction: 'admin',
    probationRoleTier: 'college_or_above',
    suggestedMinWage: '12000000',
    suggestedMaxWage: '20000000',
  },
  {
    roleKey: 'sales_cskh',
    vi: {
      title: 'Nhân viên Kinh doanh & CSKH',
      description: [
        'Mô tả công việc:',
        '- Tư vấn sản phẩm/dịch vụ, lập báo giá và theo dõi đơn hàng qua Zalo OA, Facebook, điện thoại.',
        '- Chăm sóc khách hàng sau bán, tiếp nhận phản hồi và hỗ trợ gia hạn hoặc mua lại.',
        '- Cập nhật đầy đủ lịch sử trao đổi và doanh số trên hệ thống CRM.',
        '',
        'Yêu cầu ứng viên:',
        '- Giao tiếp rõ ràng, lắng nghe tốt, có tinh thần phục vụ khách hàng.',
        '- Ưu tiên có kinh nghiệm bán hàng B2B/B2C hoặc telesales/CSKH từ 6 tháng trở lên.',
      ].join('\n'),
      evaluationCriteria: [
        'Kỹ năng lắng nghe và tư vấn giải pháp cho khách hàng',
        'Tư duy xử lý từ chối và chăm sóc sau bán',
        'Kỷ luật cập nhật CRM và bám sát chỉ tiêu doanh số',
      ],
      requiredSkills: ['Tư vấn bán hàng', 'Chăm sóc khách hàng', 'CRM', 'Zalo OA'],
    },
    en: {
      title: 'Sales & Customer Support Specialist',
      description: [
        'Key responsibilities:',
        '- Consult customers on products/services, issue quotes, and follow up via Zalo OA, Facebook, and phone.',
        '- Deliver post-sale care, resolve inquiries, and drive repeat orders or renewals.',
        '- Keep CRM pipeline stages, call notes, and follow-up tasks up to date.',
        '',
        'Requirements:',
        '- Clear communication, active listening, and strong customer empathy.',
        '- 6+ months of B2B/B2C sales or customer support experience preferred.',
      ].join('\n'),
      evaluationCriteria: [
        'Consultative selling and customer communication',
        'Objection handling and post-sale retention mindset',
        'CRM discipline and target execution',
      ],
      requiredSkills: ['Consultative Sales', 'Customer Support', 'CRM', 'Zalo OA'],
    },
    contractType: 'fixed_term',
    payFunction: 'sales',
    probationRoleTier: 'college_or_above',
    suggestedMinWage: '9000000',
    suggestedMaxWage: '18000000',
  },
  {
    roleKey: 'hr_admin',
    vi: {
      title: 'Nhân sự & Hành chính tổng hợp',
      description: [
        'Mô tả công việc:',
        '- Thực hiện tuyển dụng đầu vào, sắp xếp lịch phỏng vấn và tiếp nhận nhân sự mới (onboarding).',
        '- Theo dõi chấm công, nghỉ phép, tăng ca, hợp đồng lao động và hồ sơ nhân sự hàng tháng.',
        '- Hỗ trợ công tác hành chính văn phòng, cấp phát tài sản và nội quy lao động.',
        '',
        'Yêu cầu ứng viên:',
        '- Nắm cơ bản Bộ luật Lao động 2019 và quy trình BHXH, công lương SME.',
        '- Sử dụng tốt tin học văn phòng, giao tiếp khéo léo và bảo mật thông tin nhân sự.',
      ].join('\n'),
      evaluationCriteria: [
        'Nghiệp vụ tuyển dụng và điều phối onboarding/hợp đồng',
        'Am hiểu chấm công, BHXH và Bộ luật Lao động 2019',
        'Tính bảo mật dữ liệu nhân sự (PDPL) và tổ chức công việc',
      ],
      requiredSkills: ['Tuyển dụng', 'C&B cơ bản', 'BHXH', 'Hành chính văn phòng'],
    },
    en: {
      title: 'HR & Admin Generalist',
      description: [
        'Key responsibilities:',
        '- Coordinate candidate sourcing, interview scheduling, and new-hire onboarding.',
        '- Track monthly attendance, leave, overtime, labor contracts, and personnel records.',
        '- Manage office administration, asset handovers, and workplace policy compliance.',
        '',
        'Requirements:',
        '- Working knowledge of Vietnam Labor Code 2019, social insurance, and SME C&B processes.',
        '- Strong office software skills, tactful communication, and strict confidentiality.',
      ].join('\n'),
      evaluationCriteria: [
        'Recruiting coordination and onboarding execution',
        'Labor Code 2019, attendance, and social insurance knowledge',
        'PDPL data confidentiality and operational organization',
      ],
      requiredSkills: ['Recruiting', 'HR Operations', 'Social Insurance', 'Office Admin'],
    },
    contractType: 'fixed_term',
    payFunction: 'admin',
    probationRoleTier: 'college_or_above',
    suggestedMinWage: '10000000',
    suggestedMaxWage: '17000000',
  },
  {
    roleKey: 'store_ops',
    vi: {
      title: 'Quản lý / Vận hành cửa hàng',
      description: [
        'Mô tả công việc:',
        '- Sắp xếp lịch phân ca nhân viên cửa hàng, kiểm soát chấm công và chất lượng phục vụ tại điểm bán.',
        '- Kiểm kê hàng hóa, đối chiếu quỹ tiền mặt cuối ca và xử lý các tình huống phát sinh tại cửa hàng.',
        '- Báo cáo doanh thu ngày, tồn kho và đề xuất nhập hàng kịp thời.',
        '',
        'Yêu cầu ứng viên:',
        '- Có kinh nghiệm vận hành cửa hàng bán lẻ / F&B từ 1 năm trở lên.',
        '- Trung thực, nhanh nhẹn, chịu được nhịp độ làm việc theo ca.',
      ].join('\n'),
      evaluationCriteria: [
        'Kinh nghiệm điều phối ca làm việc và quản lý nhân sự tại điểm bán',
        'Kiểm soát tồn kho, tiền mặt cuối ca và quy trình vận hành',
        'Khả năng xử lý tình huống khách hàng tại cửa hàng',
      ],
      requiredSkills: ['Vận hành cửa hàng', 'Quản lý ca', 'Kiểm kê kho', 'POS'],
    },
    en: {
      title: 'Store Operations Lead',
      description: [
        'Key responsibilities:',
        '- Plan weekly staff shift rosters, monitor attendance, and maintain floor service quality.',
        '- Oversee inventory counts, end-of-shift cash reconciliation, and daily store issues.',
        '- Report daily sales, stock levels, and timely replenishment requests.',
        '',
        'Requirements:',
        '- 1+ year of retail or F&B store operations experience.',
        '- Honest, proactive, and comfortable with shift-based schedules.',
      ].join('\n'),
      evaluationCriteria: [
        'Shift scheduling and frontline team supervision',
        'Inventory control and end-of-shift cash reconciliation',
        'On-site customer issue resolution',
      ],
      requiredSkills: ['Store Operations', 'Shift Scheduling', 'Inventory Control', 'POS'],
    },
    contractType: 'fixed_term',
    payFunction: 'sales',
    probationRoleTier: 'intermediate_technical',
    suggestedMinWage: '8500000',
    suggestedMaxWage: '15000000',
  },
  {
    roleKey: 'software_engineer',
    vi: {
      title: 'Kỹ sư Phần mềm',
      description: [
        'Mô tả công việc:',
        '- Thiết kế, phát triển và kiểm thử các tính năng sản phẩm web/API theo yêu cầu nghiệp vụ.',
        '- Tham gia review code, tối ưu hiệu năng truy vấn cơ sở dữ liệu và đảm bảo an toàn bảo mật.',
        '- Phối hợp với Product và vận hành để xử lý sự cố và cải tiến hệ thống liên tục.',
        '',
        'Yêu cầu ứng viên:',
        '- Thành thạo TypeScript / Node.js / React hoặc ngôn ngữ backend tương đương và SQL.',
        '- Có tư duy giải quyết vấn đề rõ ràng, viết code sạch và kiểm thử đầy đủ.',
      ].join('\n'),
      evaluationCriteria: [
        'Nền tảng lập trình, cấu trúc dữ liệu và thiết kế API/SQL',
        'Chất lượng mã nguồn, tư duy kiểm thử và bảo mật',
        'Kỹ năng phân tích bài toán và gỡ lỗi thực tế',
        'Phối hợp nhóm và chủ động nhận trách nhiệm',
      ],
      requiredSkills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL'],
    },
    en: {
      title: 'Software Engineer',
      description: [
        'Key responsibilities:',
        '- Design, build, and test reliable web and API product features from business specs.',
        '- Conduct code reviews, optimize SQL queries, and uphold security best practices.',
        '- Partner with Product and Ops to troubleshoot production issues and iterate quickly.',
        '',
        'Requirements:',
        '- Strong proficiency in TypeScript / Node.js / React (or equivalent stack) and SQL.',
        '- Clear problem-solving mindset, clean code habits, and automated testing discipline.',
      ].join('\n'),
      evaluationCriteria: [
        'Core programming, API design, and SQL fundamentals',
        'Code quality, automated testing, and security awareness',
        'Practical debugging and system problem solving',
        'Team collaboration and ownership',
      ],
      requiredSkills: ['TypeScript', 'React', 'Node.js', 'PostgreSQL'],
    },
    contractType: 'indefinite',
    payFunction: 'production',
    probationRoleTier: 'college_or_above',
    suggestedMinWage: '20000000',
    suggestedMaxWage: '40000000',
  },
  {
    roleKey: 'marketing_content',
    vi: {
      title: 'Chuyên viên Marketing & Nội dung',
      description: [
        'Mô tả công việc:',
        '- Lập kế hoạch và viết bài truyền thông cho Facebook, Zalo OA, website và các chiến dịch bán hàng.',
        '- Phối hợp thiết kế ấn phẩm/video ngắn và theo dõi chỉ số tương tác, lượt hỏi mua hàng.',
        '- Tối ưu thông điệp phù hợp tệp khách hàng SME và báo cáo hiệu quả nội dung hàng tuần.',
        '',
        'Yêu cầu ứng viên:',
        '- Khả năng viết tiếng Việt mạch lạc, tự nhiên, đúng văn phong thương hiệu.',
        '- Có kinh nghiệm quản trị fanpage, viết bài SEO hoặc nội dung chuyển đổi là lợi thế.',
      ].join('\n'),
      evaluationCriteria: [
        'Tư duy nội dung và khả năng viết tiếng Việt thu hút, rõ ràng',
        'Hiểu biết kênh Facebook, Zalo OA, SEO và phễu chuyển đổi',
        'Kỹ năng đo lường hiệu quả bài viết và phối hợp sản xuất',
      ],
      requiredSkills: ['Viết nội dung', 'Social Media', 'SEO cơ bản', 'Phân tích số liệu'],
    },
    en: {
      title: 'Content & Digital Marketing Specialist',
      description: [
        'Key responsibilities:',
        '- Plan and write campaign copy for Facebook, Zalo OA, website, and product launches.',
        '- Collaborate on creative visuals/short videos and track engagement and lead conversion.',
        '- Refine messaging for SME audiences and report weekly content performance.',
        '',
        'Requirements:',
        '- Clear, persuasive writing tailored to target buyer personas.',
        '- Prior experience managing social channels, SEO articles, or performance copy preferred.',
      ].join('\n'),
      evaluationCriteria: [
        'Storytelling clarity and persuasive copywriting quality',
        'Channel knowledge across Facebook, Zalo OA, and SEO',
        'Performance tracking and creative collaboration',
      ],
      requiredSkills: ['Copywriting', 'Social Media', 'SEO', 'Campaign Analytics'],
    },
    contractType: 'fixed_term',
    payFunction: 'sales',
    probationRoleTier: 'college_or_above',
    suggestedMinWage: '10000000',
    suggestedMaxWage: '18000000',
  },
];

export const zHrSmeJdTemplatesAsk = z.strictObject({});
export type HrSmeJdTemplatesAsk = z.input<typeof zHrSmeJdTemplatesAsk>;

export const zHrSmeJdTemplatesResult = z.strictObject({
  templates: z.array(zHrSmeJdTemplate),
});
export type HrSmeJdTemplatesResult = z.infer<typeof zHrSmeJdTemplatesResult>;

export const HR_RECRUITING_FOLLOWUP_MILESTONES = [
  'interview_upcoming',
  'scorecard_overdue',
  'offer_ready_to_hire',
] as const;
export type HrRecruitingFollowUpMilestone = (typeof HR_RECRUITING_FOLLOWUP_MILESTONES)[number];

export const zHrRecruitingFollowUpQueueQuery = z.strictObject({
  legalEntityId: zId.optional(),
  milestone: z.enum(HR_RECRUITING_FOLLOWUP_MILESTONES).optional(),
  horizonDays: z.number().int().min(1).max(30).default(3),
});
export type HrRecruitingFollowUpQueueQuery = z.input<typeof zHrRecruitingFollowUpQueueQuery>;

export const zHrRecruitingFollowUpQueueItem = z.strictObject({
  candidateId: zId,
  candidateCode: z.string(),
  displayName: z.string(),
  legalEntityId: zId,
  openingId: zId.nullable(),
  openingTitle: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  stage: z.enum(HR_CANDIDATE_STAGES),
  milestone: z.enum(HR_RECRUITING_FOLLOWUP_MILESTONES),
  interviewStartsAt: zInstant.nullable(),
  interviewerUserId: zId.nullable(),
  interviewerName: z.string().nullable(),
  hasAcceptedOffer: z.boolean(),
  hasSubmittedPreboarding: z.boolean(),
  milestoneAt: zInstant.nullable(),
  hoursDelta: z.number().int(),
  managerUserId: zId.nullable(),
  hasManagerChatOptIn: z.boolean(),
});
export type HrRecruitingFollowUpQueueItem = z.infer<typeof zHrRecruitingFollowUpQueueItem>;

export const zHrRecruitingFollowUpQueueView = z.strictObject({
  totalPending: z.number().int().nonnegative(),
  interviewUpcomingCount: z.number().int().nonnegative(),
  scorecardOverdueCount: z.number().int().nonnegative(),
  offerReadyToHireCount: z.number().int().nonnegative(),
  adminChannelReady: z.boolean(),
  items: z.array(zHrRecruitingFollowUpQueueItem),
});
export type HrRecruitingFollowUpQueueView = z.infer<typeof zHrRecruitingFollowUpQueueView>;

export const zHrRecruitingRemindersSend = z.strictObject({
  legalEntityId: zId.optional(),
  milestone: z.enum(HR_RECRUITING_FOLLOWUP_MILESTONES).optional(),
  candidateIds: z.array(zId).min(1).max(100).optional(),
  horizonDays: z.number().int().min(1).max(30).default(3),
  dryRun: z.boolean().default(false),
});
export type HrRecruitingRemindersSend = z.input<typeof zHrRecruitingRemindersSend>;

export const zHrRecruitingReminderDispatchItem = z.strictObject({
  candidateId: zId,
  milestone: z.enum(HR_RECRUITING_FOLLOWUP_MILESTONES),
  queuedChannels: z.number().int().nonnegative(),
  deduplicated: z.boolean(),
  skippedNoChannel: z.boolean(),
});
export type HrRecruitingReminderDispatchItem = z.infer<typeof zHrRecruitingReminderDispatchItem>;

export const zHrRecruitingRemindersResult = z.strictObject({
  dryRun: z.boolean(),
  dateVn: z.string(),
  candidatesCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  deduplicatedCount: z.number().int().nonnegative(),
  skippedNoChannelCount: z.number().int().nonnegative(),
  items: z.array(zHrRecruitingReminderDispatchItem),
});
export type HrRecruitingRemindersResult = z.infer<typeof zHrRecruitingRemindersResult>;
