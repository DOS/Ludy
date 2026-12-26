// SPDX-License-Identifier: AGPL-3.0-only
// Vietnam SME Industry Minutes Templates catalog, deterministic AI-off Smart Context Recommender,
// Markdown note scaffold builder, non-destructive notes append helper, and org-template matcher (Initiative 4L-1, #13007).
// Pure module: zero network, zero DOM, zero AI calls, linear-time Vietnamese diacritic folding.
import {
  NOTES_BODY_MAX,
  SECTIONS_MAX,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATE_NAME_MAX,
  cleanTemplateText,
  type BuiltInSummaryTemplate,
  type MeetingLabel,
  type MeetingLink,
  type MeetingSummaryTemplate,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';

export type SmeTemplateLocale = 'vi' | 'en';

export const SME_TEMPLATE_CATEGORIES = ['all', 'sales_cs', 'projects_ops', 'hr_internal'] as const;
export type SmeTemplateCategory = (typeof SME_TEMPLATE_CATEGORIES)[number];
export type SmeTemplateAssignedCategory = Exclude<SmeTemplateCategory, 'all'>;

export const SME_TEMPLATE_IDS = [
  'sales_b2b_discovery',
  'quote_contract_close',
  'product_demo',
  'project_progress',
  'hiring_interview',
  'cs_renewal',
  'weekly_standup',
  'supplier_negotiation',
] as const;
export type SmeTemplateId = (typeof SME_TEMPLATE_IDS)[number];

export interface SmeTemplateSection {
  readonly key: string;
  readonly title: string;
  readonly hint: string;
  readonly noteCue: string;
}

export interface SmeMinutesTemplate {
  readonly id: SmeTemplateId;
  readonly category: SmeTemplateAssignedCategory;
  readonly baseTemplate: BuiltInSummaryTemplate;
  readonly name: string;
  readonly description: string;
  readonly sections: readonly SmeTemplateSection[];
}

interface BilingualText {
  readonly vi: string;
  readonly en: string;
}

interface SmeTemplateSectionBlueprint {
  readonly key: string;
  readonly title: BilingualText;
  readonly hint: BilingualText;
  readonly noteCue: BilingualText;
}

interface SmeTemplateBlueprint {
  readonly id: SmeTemplateId;
  readonly category: SmeTemplateAssignedCategory;
  readonly baseTemplate: BuiltInSummaryTemplate;
  readonly name: BilingualText;
  readonly description: BilingualText;
  readonly sections: readonly SmeTemplateSectionBlueprint[];
}

const EN_LOCALE_RE = /^en(?:-|$)/i;
const INLINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u180B-\u180E\u{E0000}-\u{E007F}]/gu;
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^a-z0-9]+/g;
const MAX_FOLD_INPUT_CHARS = 2_000;
const MAX_LABELS_SCORED = 20;
const MAX_LINKS_SCORED = 50;
const ERROR_CHAIN_MAX = 5;

export function resolveSmeTemplateLocale(locale: string | null | undefined): SmeTemplateLocale {
  return typeof locale === 'string' && EN_LOCALE_RE.test(locale.trim()) ? 'en' : 'vi';
}

export function codePointCount(text: string): number {
  if (typeof text !== 'string' || text === '') return 0;
  return Array.from(text).length;
}

function clampCodePoints(text: string, max: number): string {
  const cleaned = cleanTemplateText(text);
  if (cleaned === '') return '';
  const points = Array.from(cleaned);
  if (points.length <= max) return cleaned;
  return points.slice(0, max).join('').trim();
}

/**
 * Linear-time Vietnamese diacritic folding for deterministic matching:
 * strips control/invisible characters, folds diacritics and d/D, lowercases, and normalizes separators.
 */
export function foldVietnameseText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const bounded = raw.length > MAX_FOLD_INPUT_CHARS ? raw.slice(0, MAX_FOLD_INPUT_CHARS) : raw;
  return bounded
    .replace(INLINE_BREAK_RE, ' ')
    .replace(INVISIBLE_RE, '')
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(NON_ALNUM_RE, ' ')
    .trim();
}

/** Canonical key used to deduplicate org minutes templates by normalized name. */
export function normalizeOrgTemplateName(name: string | null | undefined): string {
  if (typeof name !== 'string') return '';
  return cleanTemplateText(name).normalize('NFC').toLowerCase();
}

const SME_TEMPLATE_BLUEPRINTS: readonly SmeTemplateBlueprint[] = [
  {
    id: 'sales_b2b_discovery',
    category: 'sales_cs',
    baseTemplate: 'customer',
    name: {
      vi: 'Sales B2B Discovery (BANT-VN)',
      en: 'B2B Sales Discovery (BANT-VN)',
    },
    description: {
      vi: 'Khám nhu cầu khách hàng B2B theo khung BANT thực chiến cho SME Việt Nam.',
      en: 'Qualify B2B customer needs using a practical Vietnam SME BANT discovery structure.',
    },
    sections: [
      {
        key: 'pain_points',
        title: {
          vi: 'Bối cảnh & Nỗi đau khách hàng',
          en: 'Customer Context & Pain Points',
        },
        hint: {
          vi: 'Tóm tắt hiện trạng vận hành, khó khăn chính và mục tiêu kinh doanh khách hàng nêu trong cuộc họp.',
          en: 'Summarize the customer current workflow, core pain points, and stated business goals.',
        },
        noteCue: {
          vi: 'Hiện trạng, điểm nghẽn chính và tác động lên doanh thu hoặc chi phí',
          en: 'Current workflow, key blockers, and revenue or cost impact',
        },
      },
      {
        key: 'budget_scope',
        title: {
          vi: 'Ngân sách & Quy mô đầu tư (BANT)',
          en: 'Budget & Investment Scope (BANT)',
        },
        hint: {
          vi: 'Ghi nhận khoảng ngân sách dự kiến, quy mô người dùng hoặc chi nhánh theo đúng số liệu đã nói.',
          en: 'Capture stated budget range, team size, or branch scope strictly as mentioned.',
        },
        noteCue: {
          vi: 'Khoảng ngân sách dự kiến, số nhân sự hoặc quy mô gói quan tâm',
          en: 'Expected budget range, headcount, or package scale',
        },
      },
      {
        key: 'authority',
        title: {
          vi: 'Người quyết định & Quy trình duyệt',
          en: 'Decision Makers & Approval Process',
        },
        hint: {
          vi: 'Liệt kê vai trò người duyệt mua, bộ phận tham gia đánh giá và các bước phê duyệt nội bộ.',
          en: 'List buyer roles, evaluating departments, and internal approval steps discussed.',
        },
        noteCue: {
          vi: 'Ai duyệt ngân sách, ai dùng trực tiếp, quy trình duyệt mua',
          en: 'Budget approver, end users, and internal sign-off flow',
        },
      },
      {
        key: 'timeline',
        title: {
          vi: 'Thời gian triển khai & Tiêu chí chọn',
          en: 'Timeline & Selection Criteria',
        },
        hint: {
          vi: 'Ghi mốc thời gian mong muốn đi vào hoạt động, tiêu chí so sánh nhà cung cấp và đối thủ được nhắc tới.',
          en: 'Record target go-live timing, evaluation criteria, and alternatives mentioned.',
        },
        noteCue: {
          vi: 'Mốc go-live mong muốn và 2-3 tiêu chí ưu tiên hàng đầu',
          en: 'Target go-live date and top 2-3 decision criteria',
        },
      },
      {
        key: 'next_steps',
        title: {
          vi: 'Bước tiếp theo & Cam kết',
          en: 'Next Steps & Commitments',
        },
        hint: {
          vi: 'Nêu rõ hành động tiếp theo đã thống nhất như lịch demo, gửi hồ sơ năng lực hoặc báo giá sơ bộ.',
          en: 'State agreed follow-up actions such as demo scheduling, proposal, or ballpark quote.',
        },
        noteCue: {
          vi: 'Lịch hẹn tiếp theo, tài liệu cần gửi và người phụ trách',
          en: 'Next meeting date, materials to send, and owners',
        },
      },
    ],
  },
  {
    id: 'quote_contract_close',
    category: 'sales_cs',
    baseTemplate: 'customer',
    name: {
      vi: 'Chốt hợp đồng & Báo giá',
      en: 'Quote & Contract Closing',
    },
    description: {
      vi: 'Theo dõi phạm vi gói dịch vụ, đơn giá, VAT, lịch thanh toán và điều khoản ký kết.',
      en: 'Track confirmed scope, pricing, VAT, payment milestones, and contract signing terms.',
    },
    sections: [
      {
        key: 'confirmed_scope',
        title: {
          vi: 'Phạm vi & Gói dịch vụ chốt',
          en: 'Confirmed Scope & Package',
        },
        hint: {
          vi: 'Liệt kê hạng mục hàng hóa, gói dịch vụ, số lượng và thời hạn sử dụng hai bên thống nhất.',
          en: 'List agreed products, service tiers, quantities, and subscription or delivery term.',
        },
        noteCue: {
          vi: 'Gói dịch vụ, số lượng, hạng mục đi kèm và giới hạn phạm vi',
          en: 'Package tier, quantities, deliverables, and scope boundaries',
        },
      },
      {
        key: 'pricing_vat',
        title: {
          vi: 'Giá trị báo giá, Chiết khấu & Thuế VAT',
          en: 'Quoted Price, Discount & VAT',
        },
        hint: {
          vi: 'Ghi chính xác đơn giá, tổng giá trị, mức chiết khấu và thuế VAT chỉ theo đúng con số đã trao đổi.',
          en: 'Record unit price, total value, discounts, and VAT strictly as stated in the call.',
        },
        noteCue: {
          vi: 'Tổng giá trị trước/sau VAT, chiết khấu và hiệu lực báo giá',
          en: 'Pre/post-VAT totals, discounts, and quote validity',
        },
      },
      {
        key: 'payment_invoice',
        title: {
          vi: 'Điều khoản thanh toán & Xuất hóa đơn',
          en: 'Payment Terms & Invoicing',
        },
        hint: {
          vi: 'Tóm tắt tỷ lệ tạm ứng, đợt thanh toán, hạn công nợ và thời điểm xuất hóa đơn điện tử.',
          en: 'Summarize deposit percentage, payment installments, due terms, and e-invoice timing.',
        },
        noteCue: {
          vi: 'Các đợt thanh toán, hình thức chuyển khoản và lịch xuất hóa đơn VAT',
          en: 'Payment milestones, transfer method, and VAT invoice schedule',
        },
      },
      {
        key: 'legal_conditions',
        title: {
          vi: 'Điều khoản pháp lý & Yêu cầu chỉnh sửa',
          en: 'Legal Terms & Redlines',
        },
        hint: {
          vi: 'Ghi nhận các điểm cần sửa trong dự thảo hợp đồng, cam kết bảo mật, bảo hành hoặc phạt chậm.',
          en: 'Capture requested contract redlines, confidentiality, warranty, or SLA clauses.',
        },
        noteCue: {
          vi: 'Các điều khoản khách yêu cầu chỉnh sửa trước khi trình ký',
          en: 'Contract clauses requiring legal or commercial edits',
        },
      },
      {
        key: 'signing_plan',
        title: {
          vi: 'Lịch ký hợp đồng & Người phụ trách',
          en: 'Signing Schedule & Owners',
        },
        hint: {
          vi: 'Ghi hình thức ký số hay ký giấy, ngày dự kiến ký và đầu mối gửi hợp đồng hai bên.',
          en: 'Note eSign or wet-ink signing mode, target signing date, and responsible coordinators.',
        },
        noteCue: {
          vi: 'Hình thức ký (ký số/bản cứng), ngày chốt ký và đầu mối xử lý',
          en: 'Signing method, target close date, and follow-up owner',
        },
      },
    ],
  },
  {
    id: 'product_demo',
    category: 'sales_cs',
    baseTemplate: 'customer',
    name: {
      vi: 'Demo sản phẩm & Giải pháp',
      en: 'Product & Solution Demo',
    },
    description: {
      vi: 'Ghi lại bài toán đã trình diễn, câu hỏi kỹ thuật, yêu cầu tích hợp và kế hoạch dùng thử.',
      en: 'Capture demonstrated workflows, technical questions, integration needs, and trial plans.',
    },
    sections: [
      {
        key: 'use_cases',
        title: {
          vi: 'Bài toán khách hàng cần giải quyết',
          en: 'Customer Use Cases',
        },
        hint: {
          vi: 'Tóm tắt các quy trình và tình huống sử dụng thực tế khách hàng muốn kiểm chứng trong buổi demo.',
          en: 'Summarize the real-world workflows and scenarios the customer wanted to validate.',
        },
        noteCue: {
          vi: 'Quy trình ưu tiên khách muốn xem và kết quả kỳ vọng',
          en: 'Priority workflows requested and expected outcomes',
        },
      },
      {
        key: 'demo_highlights',
        title: {
          vi: 'Tính năng đã trình diễn & Điểm nổi bật',
          en: 'Demonstrated Features & Highlights',
        },
        hint: {
          vi: 'Ghi lại các phân hệ đã trình diễn và điểm khách hàng phản hồi tích cực hoặc quan tâm nhất.',
          en: 'List demonstrated capabilities and the highlights that resonated most with the customer.',
        },
        noteCue: {
          vi: 'Các tính năng đã chạy thử và điểm khách đánh giá cao',
          en: 'Shown features and points of strongest customer interest',
        },
      },
      {
        key: 'questions_objections',
        title: {
          vi: 'Câu hỏi kỹ thuật & Băn khoăn',
          en: 'Technical Questions & Objections',
        },
        hint: {
          vi: 'Liệt kê câu hỏi về bảo mật, phân quyền, tốc độ, chi phí vận hành và nội dung cần trả lời bổ sung.',
          en: 'List questions on security, permissions, performance, operating cost, and open answers.',
        },
        noteCue: {
          vi: 'Thắc mắc kỹ thuật, rào cản chuyển đổi và câu hỏi cần phản hồi lại',
          en: 'Technical concerns, migration hurdles, and open questions',
        },
      },
      {
        key: 'customization',
        title: {
          vi: 'Yêu cầu tùy chỉnh hoặc tích hợp',
          en: 'Customization & Integration Needs',
        },
        hint: {
          vi: 'Ghi nhận nhu cầu kết nối kế toán, ERP, hóa đơn điện tử, ngân hàng hoặc nhập dữ liệu cũ.',
          en: 'Note integration needs with accounting, ERP, e-invoicing, banking, or data import.',
        },
        noteCue: {
          vi: 'Hệ thống đang dùng cần kết nối và dữ liệu cần chuyển đổi',
          en: 'Existing systems to connect and legacy data to migrate',
        },
      },
      {
        key: 'poc_next_steps',
        title: {
          vi: 'Kế hoạch dùng thử (POC) & Bước tiếp theo',
          en: 'Trial (POC) Plan & Next Steps',
        },
        hint: {
          vi: 'Ghi phạm vi tài khoản dùng thử, tiêu chí đánh giá thành công và lịch họp rà soát tiếp theo.',
          en: 'Record trial account scope, success criteria, and the scheduled review session.',
        },
        noteCue: {
          vi: 'Thời gian dùng thử, tiêu chí đánh giá và lịch buổi rà soát',
          en: 'Trial window, success criteria, and follow-up review date',
        },
      },
    ],
  },
  {
    id: 'project_progress',
    category: 'projects_ops',
    baseTemplate: 'briefing',
    name: {
      vi: 'Họp tiến độ & Bàn giao dự án',
      en: 'Project Progress & Handover',
    },
    description: {
      vi: 'Kiểm soát hạng mục hoàn thành, mốc nghiệm thu, phát sinh, rủi ro và lịch bàn giao dự án.',
      en: 'Track completed deliverables, acceptance milestones, scope changes, risks, and handover.',
    },
    sections: [
      {
        key: 'completed_work',
        title: {
          vi: 'Hạng mục hoàn thành kỳ này',
          en: 'Completed Deliverables',
        },
        hint: {
          vi: 'Liệt kê công việc, sản phẩm hoặc gói thầu đã hoàn tất so với kế hoạch kỳ trước.',
          en: 'List completed tasks, deliverables, or work packages compared against the prior plan.',
        },
        noteCue: {
          vi: 'Các hạng mục đã xong và bằng chứng/kết quả kiểm thử',
          en: 'Completed items and verification or QA results',
        },
      },
      {
        key: 'milestones_acceptance',
        title: {
          vi: 'Tiến độ mốc quan trọng & Nghiệm thu',
          en: 'Milestones & Acceptance Status',
        },
        hint: {
          vi: 'Tóm tắt trạng thái từng mốc bàn giao, tiến độ nghiệm thu và điều kiện chốt giai đoạn.',
          en: 'Summarize milestone status, acceptance progress, and sign-off readiness.',
        },
        noteCue: {
          vi: 'Mốc kế hoạch vs thực tế, tình trạng biên bản nghiệm thu',
          en: 'Planned vs actual milestones and acceptance sign-off status',
        },
      },
      {
        key: 'risks_changes',
        title: {
          vi: 'Rủi ro, Vướng mắc & Phát sinh',
          en: 'Risks, Blockers & Change Requests',
        },
        hint: {
          vi: 'Ghi rõ các điểm chậm tiến độ, yêu cầu phát sinh ngoài phạm vi và phương án xử lý.',
          en: 'Detail schedule delays, blockers, out-of-scope change requests, and mitigation plans.',
        },
        noteCue: {
          vi: 'Điểm nghẽn cần gỡ, hạng mục phát sinh và ảnh hưởng tiến độ/chi phí',
          en: 'Active blockers, change requests, and schedule/cost impact',
        },
      },
      {
        key: 'handover_artifacts',
        title: {
          vi: 'Tài liệu bàn giao & Trách nhiệm',
          en: 'Handover Artifacts & Ownership',
        },
        hint: {
          vi: 'Liệt kê hồ sơ, tài liệu hướng dẫn, tài khoản bàn giao và người chịu trách nhiệm tiếp nhận.',
          en: 'List handover documents, guides, credentials transfer, and receiving owners.',
        },
        noteCue: {
          vi: 'Danh mục hồ sơ bàn giao, lịch đào tạo và người tiếp nhận',
          en: 'Handover checklist, training schedule, and receiving owner',
        },
      },
      {
        key: 'next_week_plan',
        title: {
          vi: 'Kế hoạch tuần tới & Hạn xử lý',
          en: 'Next Week Plan & Deadlines',
        },
        hint: {
          vi: 'Ghi các công việc ưu tiên kỳ tới, đầu mối thực hiện và hạn hoàn thành đã thống nhất.',
          en: 'Record next-period priorities, assigned owners, and agreed due dates.',
        },
        noteCue: {
          vi: 'Việc ưu tiên kỳ tới, người phụ trách và hạn hoàn thành',
          en: 'Upcoming tasks, assignees, and target deadlines',
        },
      },
    ],
  },
  {
    id: 'hiring_interview',
    category: 'hr_internal',
    baseTemplate: 'one_on_one',
    name: {
      vi: 'Phỏng vấn tuyển dụng SME',
      en: 'SME Hiring Interview',
    },
    description: {
      vi: 'Đánh giá ứng viên có cấu trúc: kinh nghiệm, tình huống thực tế, văn hóa và kỳ vọng.',
      en: 'Structured candidate evaluation covering experience, case solving, team fit, and offer expectations.',
    },
    sections: [
      {
        key: 'experience',
        title: {
          vi: 'Kinh nghiệm chuyên môn & Thành tích',
          en: 'Experience & Track Record',
        },
        hint: {
          vi: 'Tóm tắt kinh nghiệm liên quan trực tiếp vị trí tuyển dụng và kết quả nổi bật ứng viên chia sẻ.',
          en: 'Summarize role-relevant experience and concrete achievements shared by the candidate.',
        },
        noteCue: {
          vi: 'Dự án tiêu biểu, phạm vi trách nhiệm và kết quả định lượng',
          en: 'Key projects, scope of ownership, and measurable outcomes',
        },
      },
      {
        key: 'case_solving',
        title: {
          vi: 'Tình huống thực tế & Năng lực xử lý',
          en: 'Case Study & Problem Solving',
        },
        hint: {
          vi: 'Ghi nhận cách ứng viên phân tích tình huống nghiệp vụ, tư duy giải quyết vấn đề và điểm mạnh/yếu.',
          en: 'Note how the candidate analyzed practical scenarios, problem-solving logic, and gaps.',
        },
        noteCue: {
          vi: 'Cách tiếp cận bài toán, tư duy thực tế và câu trả lời nổi bật',
          en: 'Approach to case questions, practical judgment, and strengths/gaps',
        },
      },
      {
        key: 'culture_fit',
        title: {
          vi: 'Mức độ phù hợp văn hóa đội ngũ',
          en: 'Team & Culture Fit',
        },
        hint: {
          vi: 'Ghi nhận động lực ứng tuyển, phong cách phối hợp nhóm và mức độ chủ động trong môi trường SME.',
          en: 'Capture motivation, collaboration style, and ownership mindset for an SME team.',
        },
        noteCue: {
          vi: 'Động lực chuyển việc, thái độ học hỏi và khả năng phối hợp nhóm',
          en: 'Career motivation, adaptability, and collaboration style',
        },
      },
      {
        key: 'compensation_timing',
        title: {
          vi: 'Kỳ vọng lương, Phúc lợi & Ngày nhận việc',
          en: 'Compensation & Start Date',
        },
        hint: {
          vi: 'Ghi mức thu nhập kỳ vọng, điều kiện thử việc và thời gian có thể nhận việc nếu đạt yêu cầu.',
          en: 'Record stated salary expectations, probation notes, and earliest available start date.',
        },
        noteCue: {
          vi: 'Mức lương mong muốn, thời gian báo nghỉ và ngày có thể onboard',
          en: 'Expected compensation, notice period, and earliest start date',
        },
      },
      {
        key: 'hiring_recommendation',
        title: {
          vi: 'Đánh giá chung & Đề xuất vòng tiếp',
          en: 'Overall Assessment & Next Round',
        },
        hint: {
          vi: 'Tóm tắt kết luận sơ bộ của hội đồng phỏng vấn, điểm cần kiểm tra thêm và bước tiếp theo.',
          en: 'Summarize interviewer recommendation, points to verify, and next hiring stage.',
        },
        noteCue: {
          vi: 'Đề xuất (Đi tiếp / Cân nhắc / Dừng) và điểm cần kiểm chứng thêm',
          en: 'Recommendation (Advance / Hold / Pass) and open checks',
        },
      },
    ],
  },
  {
    id: 'cs_renewal',
    category: 'sales_cs',
    baseTemplate: 'customer',
    name: {
      vi: 'CSKH, Triển khai & Gia hạn',
      en: 'Customer Success, Onboarding & Renewal',
    },
    description: {
      vi: 'Rà soát mức độ sử dụng, vướng mắc vận hành, giá trị đạt được và phương án gia hạn.',
      en: 'Review product adoption, operational blockers, realized value, and renewal terms.',
    },
    sections: [
      {
        key: 'adoption_health',
        title: {
          vi: 'Tình trạng sử dụng & Mức độ hài lòng',
          en: 'Adoption & Customer Health',
        },
        hint: {
          vi: 'Ghi nhận mức độ đội ngũ khách hàng đang sử dụng thực tế và đánh giá chung về dịch vụ.',
          en: 'Capture active usage level across the customer team and overall satisfaction.',
        },
        noteCue: {
          vi: 'Tần suất sử dụng, nhóm dùng tốt/chưa dùng và phản hồi chung',
          en: 'Usage frequency, active teams, and overall customer sentiment',
        },
      },
      {
        key: 'open_issues',
        title: {
          vi: 'Vấn đề vận hành & Hỗ trợ đang mở',
          en: 'Open Operational Issues & Support',
        },
        hint: {
          vi: 'Liệt kê sự cố, lỗi vận hành, yêu cầu đào tạo lại hoặc vướng mắc chưa xử lý dứt điểm.',
          en: 'List unresolved incidents, training gaps, or operational friction raised by the customer.',
        },
        noteCue: {
          vi: 'Vướng mắc cần xử lý gấp, yêu cầu đào tạo và mức độ ưu tiên',
          en: 'Urgent blockers, retraining requests, and priority level',
        },
      },
      {
        key: 'value_expansion',
        title: {
          vi: 'Giá trị đạt được & Nhu cầu mở rộng',
          en: 'Realized Value & Expansion Needs',
        },
        hint: {
          vi: 'Ghi hiệu quả khách hàng đã thấy rõ và nhu cầu mở rộng thêm người dùng, chi nhánh hoặc tính năng.',
          en: 'Record tangible business value achieved and opportunities for additional seats or modules.',
        },
        noteCue: {
          vi: 'Kết quả nổi bật khách ghi nhận và nhu cầu nâng gói/mở rộng',
          en: 'Documented wins and potential upsell or expansion needs',
        },
      },
      {
        key: 'renewal_terms',
        title: {
          vi: 'Phương án gia hạn & Ưu đãi dịch vụ',
          en: 'Renewal Plan & Commercial Terms',
        },
        hint: {
          vi: 'Tóm tắt kỳ gia hạn đề xuất, mức giá, ưu đãi đi kèm và điều kiện khách hàng cần để chốt gia hạn.',
          en: 'Summarize renewal period, pricing, incentives, and conditions needed to renew.',
        },
        noteCue: {
          vi: 'Thời hạn gia hạn, báo giá gia hạn và mốc chốt thanh toán',
          en: 'Renewal cycle, commercial proposal, and target renewal date',
        },
      },
      {
        key: 'care_plan',
        title: {
          vi: 'Kế hoạch chăm sóc & Đầu mối phụ trách',
          en: 'Follow-up Plan & Account Owners',
        },
        hint: {
          vi: 'Ghi lịch buổi hướng dẫn, rà soát khắc phục và đầu mối chịu trách nhiệm của hai bên.',
          en: 'Record follow-up check-ins, remediation schedule, and owners on both sides.',
        },
        noteCue: {
          vi: 'Hành động chăm sóc tiếp theo, lịch kiểm tra lại và người phụ trách',
          en: 'Next check-in date, follow-up actions, and account owners',
        },
      },
    ],
  },
  {
    id: 'weekly_standup',
    category: 'hr_internal',
    baseTemplate: 'briefing',
    name: {
      vi: 'Họp giao ban tuần ban điều hành',
      en: 'Weekly Executive Standup',
    },
    description: {
      vi: 'Đồng bộ KPI tuần, điểm nghẽn liên phòng ban, quyết định điều hành và ưu tiên tuần mới.',
      en: 'Align weekly KPIs, cross-team blockers, leadership decisions, and next-week priorities.',
    },
    sections: [
      {
        key: 'kpi_results',
        title: {
          vi: 'Chỉ số KPI & Kết quả nổi bật tuần qua',
          en: 'KPIs & Key Results Last Week',
        },
        hint: {
          vi: 'Tóm tắt số liệu doanh thu, sản lượng, tiến độ và kết quả trọng yếu từng bộ phận báo cáo.',
          en: 'Summarize revenue, output, delivery metrics, and key wins reported by each team.',
        },
        noteCue: {
          vi: 'KPI chính tuần qua (đạt/chưa đạt) và kết quả nổi bật từng bộ phận',
          en: 'Key weekly KPIs (hit/missed) and notable team wins',
        },
      },
      {
        key: 'blockers',
        title: {
          vi: 'Tồn đọng & Điểm nghẽn cần tháo gỡ',
          en: 'Blockers & Escalations',
        },
        hint: {
          vi: 'Liệt kê các việc trễ hạn, thiếu nguồn lực hoặc vướng mắc cần ban điều hành quyết định.',
          en: 'List overdue items, resource bottlenecks, and escalations needing leadership action.',
        },
        noteCue: {
          vi: 'Việc chậm tiến độ, nguyên nhân gốc và đề xuất tháo gỡ',
          en: 'Delayed items, root causes, and proposed unblocking actions',
        },
      },
      {
        key: 'decisions',
        title: {
          vi: 'Quyết định điều hành & Phân bổ nguồn lực',
          en: 'Leadership Decisions & Resources',
        },
        hint: {
          vi: 'Ghi rõ các quyết định đã chốt về ưu tiên, ngân sách, nhân sự hoặc điều chỉnh kế hoạch.',
          en: 'Record leadership decisions on priorities, budget allocation, staffing, or plan changes.',
        },
        noteCue: {
          vi: 'Các quyết định đã thông qua và thay đổi phân bổ nguồn lực',
          en: 'Approved decisions and resource reallocation changes',
        },
      },
      {
        key: 'next_priorities',
        title: {
          vi: 'Ưu tiên trọng tâm tuần tới',
          en: 'Top Priorities Next Week',
        },
        hint: {
          vi: 'Nêu 3 đến 5 mục tiêu quan trọng nhất tuần tới cùng người chịu trách nhiệm chính.',
          en: 'State the top 3 to 5 priorities for next week with clear single-threaded owners.',
        },
        noteCue: {
          vi: 'Top mục tiêu tuần mới, đầu mối chịu trách nhiệm và hạn chót',
          en: 'Top priorities, responsible owners, and target dates',
        },
      },
      {
        key: 'cross_team',
        title: {
          vi: 'Việc cần phối hợp liên phòng ban',
          en: 'Cross-Team Dependencies',
        },
        hint: {
          vi: 'Ghi rõ các điểm bàn giao giữa Bán hàng, Vận hành, Kỹ thuật và Kế toán cần theo sát.',
          en: 'Capture handoffs and dependencies across Sales, Operations, Engineering, and Finance.',
        },
        noteCue: {
          vi: 'Đầu việc cần phòng ban khác hỗ trợ và mốc thời gian cần nhận',
          en: 'Cross-team handoffs and required delivery timestamps',
        },
      },
    ],
  },
  {
    id: 'supplier_negotiation',
    category: 'projects_ops',
    baseTemplate: 'supplier',
    name: {
      vi: 'Đàm phán nhà cung cấp & Thu mua',
      en: 'Supplier Negotiation & Procurement',
    },
    description: {
      vi: 'Chốt quy cách hàng hóa, đơn giá, công nợ, tiến độ giao hàng, SLA và xử lý khiếu nại NCC.',
      en: 'Lock in item specs, pricing, credit terms, delivery SLA, and supplier quality commitments.',
    },
    sections: [
      {
        key: 'items_specs',
        title: {
          vi: 'Danh mục hàng hóa, Số lượng & Quy cách',
          en: 'Items, Quantities & Specifications',
        },
        hint: {
          vi: 'Liệt kê mã hàng, quy cách kỹ thuật, số lượng đặt dự kiến và tiêu chuẩn chất lượng đã trao đổi.',
          en: 'List SKUs, technical specs, planned order quantities, and quality standards discussed.',
        },
        noteCue: {
          vi: 'Danh mục hàng hóa, quy cách tiêu chuẩn và số lượng đặt tối thiểu (MOQ)',
          en: 'Item list, quality specs, and order volume or MOQ',
        },
      },
      {
        key: 'pricing_credit',
        title: {
          vi: 'Đơn giá, Chiết khấu & Điều kiện công nợ',
          en: 'Unit Pricing, Discounts & Credit Terms',
        },
        hint: {
          vi: 'Ghi chính xác bảng giá, chiết khấu theo sản lượng, thời hạn công nợ và thuế VAT theo lời nói.',
          en: 'Capture unit prices, volume rebates, credit terms, and VAT strictly as stated.',
        },
        noteCue: {
          vi: 'Đơn giá chào/chốt, chiết khấu sản lượng và kỳ hạn công nợ',
          en: 'Quoted vs agreed prices, volume rebates, and payment days',
        },
      },
      {
        key: 'delivery_sla',
        title: {
          vi: 'Tiến độ giao hàng, Bảo hành & SLA',
          en: 'Delivery Schedule, Warranty & SLA',
        },
        hint: {
          vi: 'Tóm tắt thời gian giao hàng, địa điểm nhận, chính sách đổi trả, bảo hành và phạt giao trễ.',
          en: 'Summarize lead time, delivery location, returns, warranty, and late-delivery SLA.',
        },
        noteCue: {
          vi: 'Lead time giao hàng, điều kiện bảo hành và cam kết giao đúng hạn',
          en: 'Delivery lead time, warranty coverage, and SLA penalties',
        },
      },
      {
        key: 'quality_claims',
        title: {
          vi: 'Chất lượng lô trước & Khiếu nại',
          en: 'Prior Quality Issues & Claims',
        },
        hint: {
          vi: 'Ghi nhận các lỗi chất lượng, giao thiếu hoặc chậm ở lô trước và phương án khắc phục/bù trừ.',
          en: 'Record prior batch defects, shortages, or delays and agreed remediation or credits.',
        },
        noteCue: {
          vi: 'Lỗi chất lượng/thiếu hàng kỳ trước và phương án đền bù hoặc đổi trả',
          en: 'Previous defects or shortages and credit/replacement resolution',
        },
      },
      {
        key: 'supplier_commitments',
        title: {
          vi: 'Cam kết nhà cung cấp & Lịch đặt hàng',
          en: 'Supplier Commitments & PO Schedule',
        },
        hint: {
          vi: 'Nêu rõ mốc gửi báo giá cập nhật, gửi hàng mẫu, ký phụ lục hoặc lịch phát hành đơn đặt hàng (PO).',
          en: 'State deadlines for revised quotes, samples, contract addendum, or PO issuance.',
        },
        noteCue: {
          vi: 'Mốc NCC gửi lại báo giá/hàng mẫu và ngày phát hành PO',
          en: 'Supplier quote/sample due date and target PO release date',
        },
      },
    ],
  },
];

function materializeTemplate(bp: SmeTemplateBlueprint, locale: SmeTemplateLocale): SmeMinutesTemplate {
  return {
    id: bp.id,
    category: bp.category,
    baseTemplate: bp.baseTemplate,
    name: clampCodePoints(bp.name[locale], TEMPLATE_NAME_MAX),
    description: cleanTemplateText(bp.description[locale]),
    sections: bp.sections.slice(0, SECTIONS_MAX).map((section) => ({
      key: section.key,
      title: clampCodePoints(section.title[locale], SECTION_TITLE_MAX),
      hint: clampCodePoints(section.hint[locale], SECTION_HINT_MAX),
      noteCue: cleanTemplateText(section.noteCue[locale]),
    })),
  };
}

const CATALOG_CACHE: Readonly<Record<SmeTemplateLocale, readonly SmeMinutesTemplate[]>> = {
  vi: SME_TEMPLATE_BLUEPRINTS.map((bp) => materializeTemplate(bp, 'vi')),
  en: SME_TEMPLATE_BLUEPRINTS.map((bp) => materializeTemplate(bp, 'en')),
};

const BILINGUAL_NAME_KEYS: ReadonlyMap<SmeTemplateId, readonly string[]> = new Map<SmeTemplateId, readonly string[]>(
  SME_TEMPLATE_BLUEPRINTS.map((bp) => [
    bp.id,
    Array.from(
      new Set(
        [normalizeOrgTemplateName(bp.name.vi), normalizeOrgTemplateName(bp.name.en)].filter((key) => key !== ''),
      ),
    ),
  ]),
);

export function getSmeMinutesTemplates(locale: SmeTemplateLocale = 'vi'): readonly SmeMinutesTemplate[] {
  return CATALOG_CACHE[locale];
}

export function getSmeMinutesTemplateById(
  id: SmeTemplateId,
  locale: SmeTemplateLocale = 'vi',
): SmeMinutesTemplate {
  const list = CATALOG_CACHE[locale];
  const found = list.find((item) => item.id === id);
  return found ?? list[0]!;
}

export function filterSmeMinutesTemplates(
  templates: readonly SmeMinutesTemplate[],
  category: SmeTemplateCategory,
): readonly SmeMinutesTemplate[] {
  if (category === 'all') return templates;
  return templates.filter((item) => item.category === category);
}

/** Builds a contract-compliant payload for `orpc.meetings.template.create`. */
export function buildOrgTemplateCreatePayload(
  template: Pick<SmeMinutesTemplate, 'name' | 'sections'>,
): { name: string; sections: Array<{ title: string; hint: string }> } {
  const name = clampCodePoints(template.name, TEMPLATE_NAME_MAX);
  const seenTitles = new Set<string>();
  const sections: Array<{ title: string; hint: string }> = [];
  for (const section of template.sections) {
    if (sections.length >= SECTIONS_MAX) break;
    const title = clampCodePoints(section.title, SECTION_TITLE_MAX);
    if (title === '' || seenTitles.has(title)) continue;
    seenTitles.add(title);
    sections.push({
      title,
      hint: clampCodePoints(section.hint, SECTION_HINT_MAX),
    });
  }
  return { name, sections };
}

/**
 * Finds an active (non-archived) org template whose normalized name matches the given SME template
 * in either Vietnamese or English so installs stay deduplicated across UI languages.
 */
export function findMatchingActiveOrgTemplate(
  template: Pick<SmeMinutesTemplate, 'id' | 'name'>,
  orgTemplates: readonly MinutesTemplateView[] | null | undefined,
): MinutesTemplateView | null {
  if (!Array.isArray(orgTemplates) || orgTemplates.length === 0) return null;
  const acceptedKeys = new Set<string>(BILINGUAL_NAME_KEYS.get(template.id) ?? []);
  const currentKey = normalizeOrgTemplateName(template.name);
  if (currentKey !== '') acceptedKeys.add(currentKey);
  if (acceptedKeys.size === 0) return null;

  for (const item of orgTemplates) {
    if (!item || typeof item !== 'object' || item.archived) continue;
    const itemKey = normalizeOrgTemplateName(item.name);
    if (itemKey !== '' && acceptedKeys.has(itemKey)) {
      return item;
    }
  }
  return null;
}

export function countActiveOrgTemplates(
  orgTemplates: readonly Pick<MinutesTemplateView, 'archived'>[] | null | undefined,
): number {
  if (!Array.isArray(orgTemplates)) return 0;
  let active = 0;
  for (const item of orgTemplates) {
    if (item && typeof item === 'object' && !item.archived) active += 1;
  }
  return active;
}

export function canInstallMoreOrgTemplates(activeCount: number): boolean {
  return Number.isFinite(activeCount) && activeCount < TEMPLATES_ACTIVE_MAX;
}

/**
 * Builds a structured Markdown note scaffold (`## <Section>`) ready to preview, copy,
 * or non-destructively insert into personal meeting notes (100% AI-off).
 */
export function buildSmeTemplateNoteScaffold(template: Pick<SmeMinutesTemplate, 'name' | 'sections'>): string {
  const header = `# ${cleanTemplateText(template.name)}`;
  const blocks: string[] = [header];
  for (const section of template.sections) {
    const title = cleanTemplateText(section.title);
    if (title === '') continue;
    const cue = cleanTemplateText(section.noteCue);
    blocks.push(cue !== '' ? `## ${title}\n- ${cue}:` : `## ${title}\n-`);
  }
  return blocks.join('\n\n').normalize('NFC');
}

export type AppendSmeScaffoldResult =
  | { readonly kind: 'ok'; readonly nextBody: string; readonly mode: 'initialized' | 'appended' }
  | { readonly kind: 'already' }
  | { readonly kind: 'full'; readonly needed: number; readonly max: number };

function extractMarkdownHeadingsByPrefix(body: string, prefix: '# ' | '## '): Set<string> {
  const set = new Set<string>();
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) {
      const normalized = cleanTemplateText(trimmed.slice(prefix.length)).toLowerCase();
      if (normalized !== '') set.add(normalized);
    }
  }
  return set;
}

/**
 * Non-destructively initializes or appends a template's Markdown note scaffold to existing personal notes.
 * Never truncates or overwrites existing text; enforces `NOTES_BODY_MAX` in Unicode code points.
 */
export function appendSmeScaffoldToNotes(
  existingBody: string | null | undefined,
  scaffold: string,
  maxCodePoints: number = NOTES_BODY_MAX,
): AppendSmeScaffoldResult {
  const limit = Number.isFinite(maxCodePoints) && maxCodePoints > 0 ? Math.floor(maxCodePoints) : NOTES_BODY_MAX;
  const normalizedExisting = typeof existingBody === 'string' ? existingBody.replace(/\r\n?/g, '\n') : '';
  const normalizedScaffold = typeof scaffold === 'string' ? scaffold.replace(/\r\n?/g, '\n').trim() : '';
  if (normalizedScaffold === '') {
    return { kind: 'already' };
  }

  const trimmedExisting = normalizedExisting.trimEnd();
  if (trimmedExisting.trim() === '') {
    const needed = codePointCount(normalizedScaffold);
    if (needed > limit) return { kind: 'full', needed, max: limit };
    return { kind: 'ok', nextBody: normalizedScaffold, mode: 'initialized' };
  }

  // Idempotency guard: require both the scaffold's top-level `# <Template>` header (when present)
  // AND every `## <Section>` heading to exist so manual user headings without this template are never falsely skipped.
  const scaffoldTopHeaders = extractMarkdownHeadingsByPrefix(normalizedScaffold, '# ');
  const scaffoldHeadings = extractMarkdownHeadingsByPrefix(normalizedScaffold, '## ');
  if (scaffoldHeadings.size > 0) {
    const existingTopHeaders = extractMarkdownHeadingsByPrefix(trimmedExisting, '# ');
    const existingHeadings = extractMarkdownHeadingsByPrefix(trimmedExisting, '## ');
    let allTopPresent = true;
    for (const topHeader of scaffoldTopHeaders) {
      if (!existingTopHeaders.has(topHeader)) {
        allTopPresent = false;
        break;
      }
    }
    let allSectionsPresent = allTopPresent;
    if (allSectionsPresent) {
      for (const heading of scaffoldHeadings) {
        if (!existingHeadings.has(heading)) {
          allSectionsPresent = false;
          break;
        }
      }
    }
    if (allSectionsPresent) return { kind: 'already' };
  } else if (trimmedExisting.includes(normalizedScaffold)) {
    return { kind: 'already' };
  }

  const nextBody = `${trimmedExisting}\n\n${normalizedScaffold}`;
  const needed = codePointCount(nextBody);
  if (needed > limit) {
    return { kind: 'full', needed, max: limit };
  }
  return { kind: 'ok', nextBody, mode: 'appended' };
}

// ---------- Deterministic Smart Context Recommender (100% AI-off, linear-time) ----------

const TEMPLATE_KEYWORDS: Readonly<Record<SmeTemplateId, readonly string[]>> = {
  hiring_interview: [
    'phong van',
    'ung vien',
    'tuyen dung',
    'thu viec',
    'interview',
    'candidate',
    'hiring',
    'recruiting',
    'nhan su',
    'cv',
    'offer',
  ],
  quote_contract_close: [
    'bao gia',
    'hop dong',
    'chot deal',
    'chot don',
    'chot goi',
    'ky ket',
    'thuong thao',
    'chiet khau',
    'thanh toan',
    'quote',
    'contract',
    'closing',
    'pricing',
    'proposal',
  ],
  product_demo: [
    'demo',
    'trinh dien',
    'giai phap',
    'poc',
    'dung thu',
    'gioi thieu san pham',
    'walkthrough',
    'trial',
    'san pham',
  ],
  sales_b2b_discovery: [
    'discovery',
    'bant',
    'khai thac nhu cau',
    'khao sat nhu cau',
    'tu van',
    'ban hang',
    'sales',
    'khach hang moi',
    'prospect',
    'co hoi',
    'lead',
  ],
  cs_renewal: [
    'cskh',
    'cham soc',
    'gia han',
    'onboarding',
    'renewal',
    'qbr',
    'bao tri',
    'ho tro khach',
    'customer success',
    'upsell',
    'phan hoi khach',
  ],
  project_progress: [
    'tien do',
    'ban giao',
    'du an',
    'nghiem thu',
    'sprint',
    'milestone',
    'handover',
    'kickoff',
    'project',
    'trien khai du an',
    'deliverable',
    'golive',
  ],
  supplier_negotiation: [
    'nha cung cap',
    'ncc',
    'thu mua',
    'mua hang',
    'dam phan gia',
    'supplier',
    'vendor',
    'procurement',
    'nhap hang',
    'cong no ncc',
    'dat hang',
  ],
  weekly_standup: [
    'giao ban',
    'hop tuan',
    'standup',
    'weekly',
    'ban dieu hanh',
    'kpi tuan',
    'tong ket tuan',
    'hop dau tuan',
    'sync tuan',
    'dieu hanh',
    'hop nhom',
  ],
};

function containsFoldedPhrase(paddedHaystack: string, phrase: string): boolean {
  if (paddedHaystack === '' || phrase === '') return false;
  return paddedHaystack.includes(` ${phrase} `);
}

function countKeywordMatches(paddedHaystack: string, keywords: readonly string[]): number {
  if (paddedHaystack === '') return 0;
  let hits = 0;
  for (const kw of keywords) {
    if (containsFoldedPhrase(paddedHaystack, kw)) {
      hits += 1;
      if (hits >= 3) break;
    }
  }
  return hits;
}

export type SmeRecommendationReasonKind =
  | 'hr_keyword'
  | 'title_and_deal'
  | 'title_and_project'
  | 'title_and_party'
  | 'title_keyword'
  | 'label_keyword'
  | 'link_deal'
  | 'link_project'
  | 'link_party'
  | 'base_template'
  | 'default';

export interface SmeRecommenderInput {
  readonly meetingTitle?: string | null | undefined;
  readonly links?: readonly Pick<MeetingLink, 'kind' | 'label'>[] | null | undefined;
  readonly labels?: readonly Pick<MeetingLabel, 'label'>[] | null | undefined;
  readonly summaryTemplate?: MeetingSummaryTemplate | null | undefined;
  readonly locale?: SmeTemplateLocale | undefined;
}

export interface SmeTemplateRecommendation {
  readonly templateId: SmeTemplateId;
  readonly score: number;
  readonly reasonKind: SmeRecommendationReasonKind;
  readonly reason: string;
}

const RECOMMENDATION_REASON_COPY: Readonly<
  Record<SmeTemplateLocale, Readonly<Record<SmeRecommendationReasonKind, string>>>
> = {
  vi: {
    hr_keyword: 'Khớp từ khóa tuyển dụng / nhân sự',
    title_and_deal: 'Khớp tiêu đề & Cơ hội bán hàng',
    title_and_project: 'Khớp tiêu đề & Dự án liên kết',
    title_and_party: 'Khớp tiêu đề & Khách hàng liên kết',
    title_keyword: 'Khớp tiêu đề cuộc họp',
    label_keyword: 'Khớp nhãn cuộc họp',
    link_deal: 'Gắn với Cơ hội bán hàng (CRM)',
    link_project: 'Gắn với Dự án đang triển khai',
    link_party: 'Gắn với Khách hàng / Đối tác',
    base_template: 'Phù hợp mẫu biên bản hiện tại',
    default: 'Mẫu phổ biến cho họp nhóm SME',
  },
  en: {
    hr_keyword: 'Matched hiring / HR keywords',
    title_and_deal: 'Matched title & linked CRM Deal',
    title_and_project: 'Matched title & linked Project',
    title_and_party: 'Matched title & linked Contact',
    title_keyword: 'Matched meeting title',
    label_keyword: 'Matched meeting labels',
    link_deal: 'Linked to a CRM Deal',
    link_project: 'Linked to an active Project',
    link_party: 'Linked to a Contact / Party',
    base_template: 'Matches current summary template',
    default: 'Popular template for SME meetings',
  },
};

/**
 * Deterministic, 100% AI-off recommender scoring all 8 Vietnam SME templates from:
 * - meetingTitle
 * - cached meetings.links.list (deal, party, project)
 * - cached meetings.label.list
 * - HR keywords (phong van, ung vien, tuyen dung, thu viec, etc.)
 * - current summaryTemplate as a soft tie-breaker
 */
export function recommendSmeTemplate(input: SmeRecommenderInput): SmeTemplateRecommendation {
  const locale = input.locale ?? 'vi';
  const foldedTitle = foldVietnameseText(input.meetingTitle);
  const paddedTitle = foldedTitle === '' ? '' : ` ${foldedTitle} `;

  const labelChunks: string[] = [];
  if (Array.isArray(input.labels)) {
    for (let i = 0; i < input.labels.length && labelChunks.length < MAX_LABELS_SCORED; i += 1) {
      const entry = input.labels[i];
      if (!entry || typeof entry !== 'object') continue;
      const folded = foldVietnameseText(entry.label);
      if (folded !== '') labelChunks.push(folded);
    }
  }
  const paddedLabels = labelChunks.length > 0 ? ` ${labelChunks.join(' ')} ` : '';

  let hasDealLink = false;
  let hasProjectLink = false;
  let hasPartyLink = false;
  const linkLabelChunks: string[] = [];
  if (Array.isArray(input.links)) {
    const limit = Math.min(input.links.length, MAX_LINKS_SCORED);
    for (let i = 0; i < limit; i += 1) {
      const link = input.links[i];
      if (!link || typeof link !== 'object') continue;
      if (link.kind === 'deal') hasDealLink = true;
      else if (link.kind === 'project') hasProjectLink = true;
      else if (link.kind === 'party') hasPartyLink = true;
      const folded = foldVietnameseText(link.label);
      if (folded !== '') linkLabelChunks.push(folded);
    }
  }
  const paddedLinkLabels = linkLabelChunks.length > 0 ? ` ${linkLabelChunks.join(' ')} ` : '';

  let bestId: SmeTemplateId = 'weekly_standup';
  let bestScore = 0;
  let bestReason: SmeRecommendationReasonKind = 'default';

  for (const id of SME_TEMPLATE_IDS) {
    const keywords = TEMPLATE_KEYWORDS[id];
    const titleHits = countKeywordMatches(paddedTitle, keywords);
    const labelHits = countKeywordMatches(paddedLabels, keywords);
    const linkLabelHits = countKeywordMatches(paddedLinkLabels, keywords);

    let score = titleHits * 5 + labelHits * 4 + linkLabelHits * 2;

    let dealBoost = false;
    let projectBoost = false;
    let partyBoost = false;
    let baseBoost = false;

    if (hasDealLink) {
      if (id === 'sales_b2b_discovery') {
        score += 6;
        dealBoost = true;
      } else if (id === 'quote_contract_close') {
        score += 5;
        dealBoost = true;
      } else if (id === 'product_demo') {
        score += 3;
        dealBoost = true;
      }
    }

    if (hasProjectLink && id === 'project_progress') {
      score += 7;
      projectBoost = true;
    }

    if (hasPartyLink) {
      if (id === 'sales_b2b_discovery' || id === 'cs_renewal') {
        score += 3;
        partyBoost = true;
      } else if (id === 'supplier_negotiation') {
        score += 2;
        partyBoost = true;
      }
    }

    if (input.summaryTemplate === 'supplier' && id === 'supplier_negotiation') {
      score += 2;
      baseBoost = true;
    } else if (input.summaryTemplate === 'one_on_one' && id === 'hiring_interview') {
      score += 1;
      baseBoost = true;
    } else if (input.summaryTemplate === 'briefing' && id === 'weekly_standup') {
      score += 1;
      baseBoost = true;
    } else if (input.summaryTemplate === 'customer' && id === 'sales_b2b_discovery') {
      score += 1;
      baseBoost = true;
    }

    if (score > bestScore) {
      bestScore = score;
      bestId = id;
      if (id === 'hiring_interview' && (titleHits > 0 || labelHits > 0)) {
        bestReason = 'hr_keyword';
      } else if (titleHits > 0 && dealBoost) {
        bestReason = 'title_and_deal';
      } else if (titleHits > 0 && projectBoost) {
        bestReason = 'title_and_project';
      } else if (titleHits > 0 && partyBoost) {
        bestReason = 'title_and_party';
      } else if (titleHits > 0) {
        bestReason = 'title_keyword';
      } else if (labelHits > 0) {
        bestReason = 'label_keyword';
      } else if (dealBoost) {
        bestReason = 'link_deal';
      } else if (projectBoost) {
        bestReason = 'link_project';
      } else if (partyBoost) {
        bestReason = 'link_party';
      } else if (baseBoost) {
        bestReason = 'base_template';
      } else {
        bestReason = 'default';
      }
    }
  }

  return {
    templateId: bestId,
    score: bestScore,
    reasonKind: bestReason,
    reason: RECOMMENDATION_REASON_COPY[locale][bestReason],
  };
}

// ---------- Error inspection helpers ----------

function readProp(value: unknown, prop: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[prop];
  } catch {
    return undefined;
  }
}

export function isNotesConflictError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < ERROR_CHAIN_MAX && current !== undefined && current !== null; depth += 1) {
    const code = readProp(current, 'code');
    const dataCode = readProp(readProp(current, 'data'), 'code');
    const status = readProp(current, 'status');
    const dataStatus = readProp(readProp(current, 'data'), 'status');
    if (
      code === 'NOTES_STALE' ||
      dataCode === 'NOTES_STALE' ||
      code === 'CONFLICT' ||
      dataCode === 'CONFLICT' ||
      status === 409 ||
      dataStatus === 409
    ) {
      return true;
    }
    current = readProp(current, 'cause');
  }
  return false;
}

export function isTemplateNameTakenError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < ERROR_CHAIN_MAX && current !== undefined && current !== null; depth += 1) {
    const code = readProp(current, 'code');
    const dataCode = readProp(readProp(current, 'data'), 'code');
    if (code === 'MINUTES_TEMPLATE_NAME_TAKEN' || dataCode === 'MINUTES_TEMPLATE_NAME_TAKEN') {
      return true;
    }
    current = readProp(current, 'cause');
  }
  return false;
}

// ---------- Bilingual UI copy ----------

export interface SmeTemplateGalleryCopy {
  readonly categories: Readonly<Record<SmeTemplateCategory, string>>;
  readonly baseTemplateNames: Readonly<Record<BuiltInSummaryTemplate, string>>;
  readonly recBarLabel: string;
  readonly recPreviewButton: string;
  readonly galleryTriggerButton: (count: number) => string;
  readonly galleryDialogTitle: string;
  readonly galleryDialogDesc: string;
  readonly galleryCloseLabel: string;
  readonly settingsTriggerButton: string;
  readonly settingsDialogTitle: string;
  readonly settingsDialogDesc: string;
  readonly categoryGroupLabel: string;
  readonly recommendedBadge: string;
  readonly installedOrgBadge: string;
  readonly sectionCountBadge: (count: number) => string;
  readonly previewButton: string;
  readonly backToListButton: string;
  readonly previewSectionsHeading: string;
  readonly previewVyHintPrefix: string;
  readonly previewScaffoldHeading: string;
  readonly previewScaffoldDesc: string;
  readonly applyOrgTemplateButton: string;
  readonly installAndApplyButton: string;
  readonly applyBaseTemplateButton: (baseName: string) => string;
  readonly insertIntoNotesButton: string;
  readonly copyScaffoldButton: string;
  readonly copiedScaffoldButton: string;
  readonly copyScaffoldFailed: string;
  readonly nonRecorderHint: string;
  readonly orgCapReachedHint: (max: number) => string;
  readonly orgPrivacyHint: string;
  readonly loadingOrgTemplates: string;
  readonly orgTemplatesLoadError: string;
  readonly appliedOrgToast: (name: string) => string;
  readonly installedAndAppliedToast: (name: string) => string;
  readonly appliedBaseToast: (baseName: string) => string;
  readonly notesInsertedToast: (mode: 'initialized' | 'appended') => string;
  readonly notesAlreadyPresent: string;
  readonly notesFullError: (max: number) => string;
  readonly notesConflictError: string;
  readonly notesDirtyError: string;
  readonly templateNameTakenError: string;
  readonly installForOrgButton: string;
  readonly alreadyInstalledButton: string;
  readonly orgCapFullButton: (max: number) => string;
  readonly installedOrgToast: (name: string) => string;
  readonly capacityCounter: (active: number, max: number) => string;
}

export const SME_TEMPLATE_GALLERY_COPY: Readonly<Record<SmeTemplateLocale, SmeTemplateGalleryCopy>> = {
  vi: {
    categories: {
      all: 'Tất cả',
      sales_cs: 'Bán hàng & CSKH',
      projects_ops: 'Dự án & Vận hành',
      hr_internal: 'Nhân sự & Nội bộ',
    },
    baseTemplateNames: {
      general: 'Tóm tắt chung',
      briefing: 'Họp giao ban',
      customer: 'Khách hàng',
      supplier: 'Nhà cung cấp',
      one_on_one: '1-1',
    },
    recBarLabel: 'Gợi ý mẫu biên bản SME',
    recPreviewButton: 'Xem trước',
    galleryTriggerButton: (count) => `Kho mẫu SME (${count})`,
    galleryDialogTitle: 'Kho mẫu biên bản SME Việt Nam',
    galleryDialogDesc:
      '8 mẫu biên bản thực chiến dùng ngay không cần thiết lập. Xem trước cấu trúc mục, gợi ý tách ý cho Vy và khung ghi chú trước khi áp dụng.',
    galleryCloseLabel: 'Đóng Kho mẫu SME',
    settingsTriggerButton: 'Cài từ Kho mẫu SME',
    settingsDialogTitle: 'Cài mẫu biên bản từ Kho mẫu SME',
    settingsDialogDesc:
      'Chọn mẫu biên bản chuẩn SME Việt Nam để cài vào danh sách mẫu của công ty chỉ với 1 lần bấm. Không ghi dữ liệu cá nhân vào mẫu.',
    categoryGroupLabel: 'Lọc theo nhóm nghiệp vụ',
    recommendedBadge: 'Gợi ý phù hợp',
    installedOrgBadge: 'Đã cài ở công ty',
    sectionCountBadge: (count) => `${count} mục`,
    previewButton: 'Xem trước',
    backToListButton: 'Quay lại danh sách',
    previewSectionsHeading: 'Cấu trúc mục biên bản & Gợi ý tách ý cho Vy',
    previewVyHintPrefix: 'Gợi ý cho Vy:',
    previewScaffoldHeading: 'Khung ghi chú Markdown (hoạt động khi tắt AI)',
    previewScaffoldDesc: 'Xem trước chính xác nội dung sẽ chèn hoặc sao chép vào Ghi chú của tôi.',
    applyOrgTemplateButton: 'Áp dụng mẫu công ty',
    installAndApplyButton: 'Cài cho công ty & Áp dụng',
    applyBaseTemplateButton: (baseName) => `Áp dụng mẫu chuẩn (${baseName})`,
    insertIntoNotesButton: 'Chèn khung vào Ghi chú của tôi',
    copyScaffoldButton: 'Sao chép khung ghi chú',
    copiedScaffoldButton: 'Đã sao chép khung',
    copyScaffoldFailed: 'Không thể sao chép vào bộ nhớ tạm trên trình duyệt này.',
    nonRecorderHint: 'Chỉ người ghi cuộc họp mới có thể đổi mẫu biên bản hoặc chèn vào Ghi chú cá nhân. Bạn có thể sao chép khung ghi chú ngay.',
    orgCapReachedHint: (max) => `Công ty đã đạt giới hạn ${max} mẫu đang dùng. Hãy lưu trữ bớt mẫu cũ hoặc áp dụng mẫu chuẩn bên dưới.`,
    orgPrivacyHint: 'Mẫu công ty là bố cục dùng chung, không chứa tên người hay thông tin cá nhân.',
    loadingOrgTemplates: 'Đang kiểm tra danh sách mẫu của công ty...',
    orgTemplatesLoadError: 'Không đọc được danh sách mẫu công ty. Bạn vẫn có thể xem trước, sao chép hoặc áp dụng mẫu chuẩn.',
    appliedOrgToast: (name) => `Đã áp dụng mẫu công ty "${name}" cho cuộc họp.`,
    installedAndAppliedToast: (name) => `Đã cài mẫu "${name}" cho công ty và áp dụng vào cuộc họp.`,
    appliedBaseToast: (baseName) => `Đã áp dụng mẫu chuẩn "${baseName}" cho cuộc họp.`,
    notesInsertedToast: (mode) =>
      mode === 'initialized'
        ? 'Đã tạo khung ghi chú mẫu trong Ghi chú của tôi.'
        : 'Đã nối thêm khung ghi chú mẫu vào cuối Ghi chú của tôi.',
    notesAlreadyPresent: 'Khung ghi chú của mẫu này đã có sẵn trong Ghi chú của tôi.',
    notesFullError: (max) => `Ghi chú sẽ vượt quá giới hạn ${max.toLocaleString('vi-VN')} ký tự nên chưa chèn để giữ nguyên nội dung cũ.`,
    notesConflictError: 'Ghi chú vừa thay đổi ở nơi khác (lỗi đồng bộ 409). Vui lòng tải lại ghi chú rồi thử chèn lại để tránh ghi đè.',
    notesDirtyError: 'Ghi chú của tôi đang có thay đổi chưa lưu. Vui lòng lưu bản nháp trước khi chèn khung mẫu.',
    templateNameTakenError: 'Mẫu cùng tên đã tồn tại trong công ty. Danh sách mẫu đang được làm mới.',
    installForOrgButton: 'Cài cho công ty',
    alreadyInstalledButton: 'Đã cài',
    orgCapFullButton: (max) => `Đã đầy (${max}/${max})`,
    installedOrgToast: (name) => `Đã cài mẫu "${name}" vào danh sách mẫu của công ty.`,
    capacityCounter: (active, max) => `Đang dùng ${active}/${max} mẫu công ty`,
  },
  en: {
    categories: {
      all: 'All',
      sales_cs: 'Sales & CS',
      projects_ops: 'Projects & Ops',
      hr_internal: 'HR & Internal',
    },
    baseTemplateNames: {
      general: 'General summary',
      briefing: 'Briefing',
      customer: 'Customer',
      supplier: 'Supplier',
      one_on_one: '1-on-1',
    },
    recBarLabel: 'Recommended SME minutes template',
    recPreviewButton: 'Preview',
    galleryTriggerButton: (count) => `SME Gallery (${count})`,
    galleryDialogTitle: 'Vietnam SME Minutes Template Gallery',
    galleryDialogDesc:
      '8 ready-to-use SME minutes templates with zero setup. Preview sections, Vy extraction hints, and the Markdown note scaffold before writing.',
    galleryCloseLabel: 'Close SME Template Gallery',
    settingsTriggerButton: 'Install from SME Gallery',
    settingsDialogTitle: 'Install from SME Template Gallery',
    settingsDialogDesc:
      'Install any ready-to-use Vietnam SME minutes template into your company templates with 1 click. Keep personal data out of templates.',
    categoryGroupLabel: 'Filter by business category',
    recommendedBadge: 'Recommended',
    installedOrgBadge: 'Installed in company',
    sectionCountBadge: (count) => `${count} sections`,
    previewButton: 'Preview',
    backToListButton: 'Back to templates',
    previewSectionsHeading: 'Minutes sections & Vy extraction hints',
    previewVyHintPrefix: 'Vy hint:',
    previewScaffoldHeading: 'Markdown note scaffold (works with AI off)',
    previewScaffoldDesc: 'Exact Markdown content to insert or copy into My Notes.',
    applyOrgTemplateButton: 'Apply company template',
    installAndApplyButton: 'Install for company & Apply',
    applyBaseTemplateButton: (baseName) => `Apply standard template (${baseName})`,
    insertIntoNotesButton: 'Insert scaffold into My Notes',
    copyScaffoldButton: 'Copy note scaffold',
    copiedScaffoldButton: 'Scaffold copied',
    copyScaffoldFailed: 'Could not copy to clipboard in this browser.',
    nonRecorderHint: 'Only the meeting recorder can change the minutes template or write to My Notes. You can copy the scaffold anytime.',
    orgCapReachedHint: (max) => `Company has reached the limit of ${max} active templates. Archive an old template or apply the standard template below.`,
    orgPrivacyHint: 'Company templates are shared layouts and must not contain personal details.',
    loadingOrgTemplates: 'Checking company templates...',
    orgTemplatesLoadError: 'Could not load company templates. You can still preview, copy, or apply a standard template.',
    appliedOrgToast: (name) => `Applied company template "${name}" to this meeting.`,
    installedAndAppliedToast: (name) => `Installed "${name}" for your company and applied it to this meeting.`,
    appliedBaseToast: (baseName) => `Applied standard template "${baseName}" to this meeting.`,
    notesInsertedToast: (mode) =>
      mode === 'initialized'
        ? 'Initialized My Notes with the template scaffold.'
        : 'Appended the template scaffold to My Notes.',
    notesAlreadyPresent: 'This template scaffold is already present in My Notes.',
    notesFullError: (max) => `Inserting would exceed the ${max.toLocaleString('en-US')} character notes limit. Existing notes were kept untouched.`,
    notesConflictError: 'My Notes changed elsewhere (409 conflict). Reload your notes and try again so nothing is overwritten.',
    notesDirtyError: 'My Notes has unsaved edits. Save your draft before inserting a scaffold.',
    templateNameTakenError: 'A company template with this name already exists. Refreshing the list.',
    installForOrgButton: 'Install for company',
    alreadyInstalledButton: 'Installed',
    orgCapFullButton: (max) => `Limit reached (${max}/${max})`,
    installedOrgToast: (name) => `Installed "${name}" into company templates.`,
    capacityCounter: (active, max) => `${active}/${max} active company templates`,
  },
};

export function getSmeTemplateGalleryCopy(locale: SmeTemplateLocale): SmeTemplateGalleryCopy {
  return SME_TEMPLATE_GALLERY_COPY[locale];
}
