// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side model for Web Meeting Playbooks & Custom Note Templates Studio (#12575):
// 5 Vietnamese SME built-in playbooks, org+user-scoped Custom Playbooks CRUD in localStorage (cap 12),
// synchronous + reactive sign-out eviction, 100% AI-off outline formatter, and ADR-0047-safe Vy prompt builder.
import {
  MEETING_SUMMARY_TEMPLATES,
  SUMMARY_TEMPLATE_SECTIONS,
  type BuiltInSummaryTemplate,
  type MeetingSummaryTemplate,
} from '@ludy/kernel-contract';

export const PLAYBOOK_STORAGE_PREFIX = 'ludy:meetings:playbooks:';
export const CUSTOM_PLAYBOOKS_MAX = 12;
export const PLAYBOOK_TITLE_MAX = 80;
export const PLAYBOOK_DESCRIPTION_MAX = 160;
export const PLAYBOOK_CUES_MIN = 1;
export const PLAYBOOK_CUES_MAX = 8;
export const PLAYBOOK_CUE_TEXT_MAX = 120;
export const PLAYBOOK_HEADINGS_MIN = 1;
export const PLAYBOOK_HEADINGS_MAX = 8;
export const PLAYBOOK_HEADING_TEXT_MAX = 80;
export const PLAYBOOK_LINKS_MAX = 4;
export const PLAYBOOK_VY_PROMPT_MAX_CHARS = 800;
export const PLAYBOOK_VY_PROMPT_MAX_BYTES = 2048;

const SCOPE_SEGMENT_MAX = 64;
const EN_LOCALE_RE = /^en(?:-|$)/i;

export type PlaybookLocale = 'vi' | 'en';

export const BUILT_IN_PLAYBOOK_IDS = [
  'bant_discovery',
  'quote_close',
  'weekly_briefing',
  'hiring_interview',
  'project_handover',
] as const;
export type BuiltInPlaybookId = (typeof BUILT_IN_PLAYBOOK_IDS)[number];

export const PLAYBOOK_ALLOWED_LINK_PATHS = [
  '/$slug/deals',
  '/$slug/contacts',
  '/$slug/quotes',
  '/$slug/sign/envelopes',
  '/$slug/tasks',
  '/$slug/projects',
  '/$slug/hr/recruiting',
  '/$slug/sales-invoices',
] as const;
export type PlaybookLinkPath = (typeof PLAYBOOK_ALLOWED_LINK_PATHS)[number];

interface PlaybookLinkMeta {
  readonly module: 'kernel' | 'crm' | 'sign' | 'projects' | 'hr' | 'finance';
  readonly label: Record<PlaybookLocale, string>;
}

const PLAYBOOK_LINK_META: Readonly<Record<PlaybookLinkPath, PlaybookLinkMeta>> = {
  '/$slug/deals': { module: 'crm', label: { vi: 'Cơ hội bán hàng', en: 'Deals (CRM)' } },
  '/$slug/contacts': { module: 'crm', label: { vi: 'Khách hàng', en: 'Contacts' } },
  '/$slug/quotes': { module: 'crm', label: { vi: 'Báo giá', en: 'Quotes' } },
  '/$slug/sign/envelopes': { module: 'sign', label: { vi: 'Hồ sơ ký số', en: 'eSign envelopes' } },
  '/$slug/tasks': { module: 'kernel', label: { vi: 'Công việc', en: 'Tasks' } },
  '/$slug/projects': { module: 'projects', label: { vi: 'Dự án', en: 'Projects' } },
  '/$slug/hr/recruiting': { module: 'hr', label: { vi: 'Tuyển dụng', en: 'Recruiting' } },
  '/$slug/sales-invoices': { module: 'finance', label: { vi: 'Hoá đơn bán hàng', en: 'Sales invoices' } },
};

export interface MeetingPlaybook {
  readonly id: string;
  readonly source: 'builtin' | 'custom';
  readonly title: string;
  readonly description: string;
  readonly baseTemplate: BuiltInSummaryTemplate;
  readonly cues: readonly string[];
  readonly headings: readonly string[];
  readonly suggestedLinks: readonly PlaybookLinkPath[];
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface PlaybooksStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export type SaveMeetingPlaybookError =
  | 'missing_scope'
  | 'empty_title'
  | 'duplicate_title'
  | 'invalid_template'
  | 'invalid_cues'
  | 'invalid_headings'
  | 'limit_reached'
  | 'storage_unavailable';

export type SaveMeetingPlaybookResult =
  | { readonly ok: true; readonly playbook: MeetingPlaybook; readonly playbooks: readonly MeetingPlaybook[] }
  | { readonly ok: false; readonly reason: SaveMeetingPlaybookError; readonly playbooks: readonly MeetingPlaybook[] };

export type DeleteMeetingPlaybookResult =
  | { readonly ok: true; readonly playbooks: readonly MeetingPlaybook[] }
  | { readonly ok: false; readonly reason: 'missing_scope' | 'storage_unavailable'; readonly playbooks: readonly MeetingPlaybook[] };

export interface MeetingPlaybooksCopy {
  readonly pickerLabel: string;
  readonly pickerNone: string;
  readonly pickerGroupBuiltIn: string;
  readonly pickerGroupCustom: string;
  readonly pickerHint: string;
  readonly studioTrigger: (count: number, max: number) => string;
  readonly liveCardTitle: string;
  readonly liveCardDesc: string;
  readonly liveEmptyHint: string;
  readonly liveProgress: (done: number, total: number) => string;
  readonly detailCardTitle: string;
  readonly detailCardDesc: string;
  readonly detailEmptyHint: string;
  readonly cuesHeading: string;
  readonly headingsHeading: string;
  readonly linksHeading: string;
  readonly copyOutline: string;
  readonly copiedOutline: string;
  readonly copyOutlineFailed: string;
  readonly applyTemplate: (templateName: string) => string;
  readonly applyTemplateApplied: (templateName: string) => string;
  readonly applyTemplateToast: (templateName: string) => string;
  readonly askVyButton: string;
  readonly askVyHint: string;
  readonly builtInBadge: string;
  readonly customBadge: string;
  readonly baseTemplatePrefix: string;
  readonly baseSectionsCount: (count: number) => string;
  readonly studioTitle: string;
  readonly studioDesc: string;
  readonly studioClose: string;
  readonly studioCounter: (count: number, max: number) => string;
  readonly studioEmptyList: string;
  readonly studioSignInRequired: string;
  readonly studioLimitHint: (max: number) => string;
  readonly studioCreateHeading: string;
  readonly studioEditHeading: string;
  readonly fieldTitle: string;
  readonly fieldTitlePlaceholder: string;
  readonly fieldDescription: string;
  readonly fieldDescriptionPlaceholder: string;
  readonly fieldBaseTemplate: string;
  readonly fieldCues: string;
  readonly fieldCuesHint: string;
  readonly fieldCuesPlaceholder: string;
  readonly fieldHeadings: string;
  readonly fieldHeadingsHint: string;
  readonly fieldHeadingsPlaceholder: string;
  readonly fieldLinks: string;
  readonly fieldLinksHint: string;
  readonly submitCreate: string;
  readonly submitUpdate: string;
  readonly cancelEdit: string;
  readonly usePlaybook: string;
  readonly editPlaybook: string;
  readonly deletePlaybook: string;
  readonly deletePlaybookAria: (title: string) => string;
  readonly editPlaybookAria: (title: string) => string;
  readonly savedSuccess: (title: string) => string;
  readonly updatedSuccess: (title: string) => string;
  readonly deletedSuccess: (title: string) => string;
  readonly templateNames: Record<BuiltInSummaryTemplate, string>;
  readonly saveErrors: Record<SaveMeetingPlaybookError, string>;
}

export const MEETING_PLAYBOOKS_COPY: Record<PlaybookLocale, MeetingPlaybooksCopy> = {
  vi: {
    pickerLabel: 'Playbook cuộc họp',
    pickerNone: 'Không dùng playbook',
    pickerGroupBuiltIn: 'Playbook SME có sẵn',
    pickerGroupCustom: 'Playbook của bạn',
    pickerHint: 'Chọn playbook để tự động chọn mẫu biên bản phù hợp và bật checklist trực tiếp khi ghi âm.',
    studioTrigger: (count, max) => `Tùy chỉnh mẫu (${count}/${max})`,
    liveCardTitle: 'Checklist theo playbook',
    liveCardDesc: 'Đánh dấu ý đã trao đổi ngay trong cuộc họp. Lưu cục bộ trên thiết bị, không gọi máy chủ và hoạt động khi tắt AI.',
    liveEmptyHint: 'Chọn một playbook ở trên để theo dõi checklist ý cần hỏi ngay khi đang ghi âm.',
    liveProgress: (done, total) => `${done}/${total}`,
    detailCardTitle: 'Playbook & Khung ghi chú cuộc họp',
    detailCardDesc: 'Áp dụng khung trao đổi chuẩn SME, sao chép dàn ý ghi chú khi tắt AI hoặc mở nhanh ứng dụng Ludy liên quan.',
    detailEmptyHint: 'Chưa gắn playbook cho cuộc họp này. Hãy chọn một playbook ở trên để xem checklist, sao chép dàn ý hoặc đổi mẫu biên bản.',
    cuesHeading: 'Checklist ý cần kiểm tra',
    headingsHeading: 'Cấu trúc mục ghi chú',
    linksHeading: 'Mở nhanh ứng dụng Ludy',
    copyOutline: 'Sao chép dàn ý',
    copiedOutline: 'Đã sao chép dàn ý',
    copyOutlineFailed: 'Không thể sao chép vào bộ nhớ tạm trên trình duyệt này.',
    applyTemplate: (name) => `Dùng mẫu biên bản: ${name}`,
    applyTemplateApplied: (name) => `Đang dùng mẫu: ${name}`,
    applyTemplateToast: (name) => `Đã chuyển mẫu biên bản sang "${name}".`,
    askVyButton: 'Hỏi Vy theo playbook',
    askVyHint: 'Mở Vy với cấu trúc playbook đã chọn (không chèn nội dung nháp hoặc văn bản tự do vào lệnh tự gửi).',
    builtInBadge: 'Có sẵn',
    customBadge: 'Tùy chỉnh',
    baseTemplatePrefix: 'Mẫu biên bản gốc',
    baseSectionsCount: (count) => (count === 0 ? 'Tóm tắt tự do' : `${count} mục chuẩn`),
    studioTitle: 'Studio Playbook & Mẫu ghi chú riêng',
    studioDesc: 'Tạo tối đa 12 playbook riêng cho tài khoản của bạn trong không gian làm việc này.',
    studioClose: 'Đóng Studio Playbook',
    studioCounter: (count, max) => `Đã tạo ${count}/${max} playbook riêng.`,
    studioEmptyList: 'Chưa có playbook riêng nào. Bạn có thể tạo mới bên dưới.',
    studioSignInRequired: 'Đang xác định tài khoản để lưu playbook riêng.',
    studioLimitHint: (max) => `Đã đạt giới hạn ${max} playbook riêng. Hãy xóa bớt hoặc chỉnh sửa mẫu hiện có.`,
    studioCreateHeading: 'Tạo playbook mới',
    studioEditHeading: 'Chỉnh sửa playbook',
    fieldTitle: 'Tên playbook',
    fieldTitlePlaceholder: 'Ví dụ: Họp chốt gói bảo trì năm',
    fieldDescription: 'Mô tả ngắn (không bắt buộc)',
    fieldDescriptionPlaceholder: 'Mục tiêu chính của buổi họp và khi nào nên dùng mẫu này',
    fieldBaseTemplate: 'Mẫu biên bản Ludy tương ứng',
    fieldCues: 'Checklist ý cần hỏi / xác nhận (mỗi dòng 1 ý, từ 1 đến 8 ý)',
    fieldCuesHint: 'Tối đa 8 ý, mỗi ý tối đa 120 ký tự.',
    fieldCuesPlaceholder: 'Ngân sách dự kiến\nNgười ký duyệt\nThời điểm triển khai',
    fieldHeadings: 'Cấu trúc mục ghi chú (mỗi dòng 1 mục, từ 1 đến 8 mục)',
    fieldHeadingsHint: 'Tối đa 8 mục, mỗi mục tối đa 80 ký tự.',
    fieldHeadingsPlaceholder: 'Bối cảnh khách hàng\nĐề xuất giải pháp\nBước tiếp theo',
    fieldLinks: 'Gợi ý mở nhanh ứng dụng Ludy (tối đa 4)',
    fieldLinksHint: 'Chỉ cho phép đường dẫn ứng dụng nội bộ Ludy.',
    submitCreate: 'Lưu playbook mới',
    submitUpdate: 'Cập nhật playbook',
    cancelEdit: 'Hủy sửa',
    usePlaybook: 'Chọn dùng',
    editPlaybook: 'Sửa',
    deletePlaybook: 'Xóa',
    deletePlaybookAria: (title) => `Xóa playbook ${title}`,
    editPlaybookAria: (title) => `Chỉnh sửa playbook ${title}`,
    savedSuccess: (title) => `Đã lưu playbook "${title}".`,
    updatedSuccess: (title) => `Đã cập nhật playbook "${title}".`,
    deletedSuccess: (title) => `Đã xóa playbook "${title}".`,
    templateNames: {
      general: 'Tóm tắt chung',
      briefing: 'Họp giao ban',
      customer: 'Khách hàng',
      supplier: 'Nhà cung cấp',
      one_on_one: '1-1',
    },
    saveErrors: {
      missing_scope: 'Chưa xác định được không gian làm việc hoặc tài khoản để lưu playbook.',
      empty_title: 'Vui lòng nhập tên playbook.',
      duplicate_title: 'Tên playbook này đã tồn tại trong danh sách của bạn.',
      invalid_template: 'Mẫu biên bản gốc không hợp lệ.',
      invalid_cues: 'Vui lòng nhập từ 1 đến 8 ý checklist hợp lệ.',
      invalid_headings: 'Vui lòng nhập từ 1 đến 8 mục ghi chú hợp lệ.',
      limit_reached: 'Đã đạt giới hạn 12 playbook riêng. Hãy xóa bớt trước khi tạo mới.',
      storage_unavailable: 'Không thể lưu trên trình duyệt này (có thể đang ở chế độ riêng tư hoặc đầy bộ nhớ).',
    },
  },
  en: {
    pickerLabel: 'Meeting playbook',
    pickerNone: 'No playbook',
    pickerGroupBuiltIn: 'Built-in SME playbooks',
    pickerGroupCustom: 'Your custom playbooks',
    pickerHint: 'Pick a playbook to sync the summary template and enable a live checklist during recording.',
    studioTrigger: (count, max) => `Custom templates (${count}/${max})`,
    liveCardTitle: 'Live playbook checklist',
    liveCardDesc: 'Tick cues as you cover them. Kept locally with zero extra requests and works with AI off.',
    liveEmptyHint: 'Select a playbook above to track live cues while recording.',
    liveProgress: (done, total) => `${done}/${total}`,
    detailCardTitle: 'Meeting Playbook & Note Outline',
    detailCardDesc: 'Use proven SME playbooks, copy a structured outline with AI off, or jump directly to linked Ludy apps.',
    detailEmptyHint: 'No playbook is active for this meeting yet. Pick a playbook above to view cues, copy an outline, or apply its base template.',
    cuesHeading: 'Checklist cues',
    headingsHeading: 'Structured note headings',
    linksHeading: 'Suggested Ludy apps',
    copyOutline: 'Copy outline',
    copiedOutline: 'Outline copied',
    copyOutlineFailed: 'Could not copy to clipboard in this browser.',
    applyTemplate: (name) => `Apply base template: ${name}`,
    applyTemplateApplied: (name) => `Current template: ${name}`,
    applyTemplateToast: (name) => `Updated summary template to "${name}".`,
    askVyButton: 'Ask Vy with playbook',
    askVyHint: 'Opens Vy with the selected playbook structure only (never embeds unpublished drafts or raw untrusted summary text).',
    builtInBadge: 'Built-in',
    customBadge: 'Custom',
    baseTemplatePrefix: 'Base template',
    baseSectionsCount: (count) => (count === 0 ? 'Free-form summary' : `${count} standard sections`),
    studioTitle: 'Custom Playbooks & Note Templates Studio',
    studioDesc: 'Create up to 12 personal playbooks scoped to your account and workspace.',
    studioClose: 'Close Playbooks Studio',
    studioCounter: (count, max) => `${count}/${max} custom playbooks saved.`,
    studioEmptyList: 'No custom playbooks yet. Create one below.',
    studioSignInRequired: 'Resolving account context before saving custom playbooks.',
    studioLimitHint: (max) => `Limit of ${max} custom playbooks reached. Delete or edit an existing playbook.`,
    studioCreateHeading: 'Create custom playbook',
    studioEditHeading: 'Edit custom playbook',
    fieldTitle: 'Playbook title',
    fieldTitlePlaceholder: 'Example: Annual maintenance renewal call',
    fieldDescription: 'Short description (optional)',
    fieldDescriptionPlaceholder: 'Main goal of this meeting and when to use it',
    fieldBaseTemplate: 'Mapped Ludy summary template',
    fieldCues: 'Checklist cues (one per line, 1 to 8 cues)',
    fieldCuesHint: 'Up to 8 cues, max 120 characters each.',
    fieldCuesPlaceholder: 'Estimated budget\nDecision maker\nTarget launch date',
    fieldHeadings: 'Structured note headings (one per line, 1 to 8 headings)',
    fieldHeadingsHint: 'Up to 8 headings, max 80 characters each.',
    fieldHeadingsPlaceholder: 'Customer context\nProposed solution\nAgreed next steps',
    fieldLinks: 'Suggested Ludy app links (up to 4)',
    fieldLinksHint: 'Only allowlisted internal Ludy paths are permitted.',
    submitCreate: 'Save custom playbook',
    submitUpdate: 'Update playbook',
    cancelEdit: 'Cancel edit',
    usePlaybook: 'Use',
    editPlaybook: 'Edit',
    deletePlaybook: 'Delete',
    deletePlaybookAria: (title) => `Delete playbook ${title}`,
    editPlaybookAria: (title) => `Edit playbook ${title}`,
    savedSuccess: (title) => `Saved playbook "${title}".`,
    updatedSuccess: (title) => `Updated playbook "${title}".`,
    deletedSuccess: (title) => `Deleted playbook "${title}".`,
    templateNames: {
      general: 'General summary',
      briefing: 'Team briefing',
      customer: 'Customer',
      supplier: 'Supplier',
      one_on_one: '1-on-1',
    },
    saveErrors: {
      missing_scope: 'Workspace or account context is unavailable for saving playbooks.',
      empty_title: 'Please enter a playbook title.',
      duplicate_title: 'A custom playbook with this title already exists.',
      invalid_template: 'Invalid base summary template.',
      invalid_cues: 'Please provide between 1 and 8 valid checklist cues.',
      invalid_headings: 'Please provide between 1 and 8 valid note headings.',
      limit_reached: 'Limit of 12 custom playbooks reached. Delete one before creating another.',
      storage_unavailable: 'Could not save to browser storage (private mode or quota full).',
    },
  },
};

interface BuiltInPlaybookSpec {
  readonly id: BuiltInPlaybookId;
  readonly baseTemplate: BuiltInSummaryTemplate;
  readonly suggestedLinks: readonly PlaybookLinkPath[];
  readonly title: Record<PlaybookLocale, string>;
  readonly description: Record<PlaybookLocale, string>;
  readonly cues: Record<PlaybookLocale, readonly string[]>;
  readonly headings: Record<PlaybookLocale, readonly string[]>;
}

const BUILT_IN_PLAYBOOK_SPECS: readonly BuiltInPlaybookSpec[] = [
  {
    id: 'bant_discovery',
    baseTemplate: 'customer',
    suggestedLinks: ['/$slug/deals', '/$slug/contacts'],
    title: {
      vi: 'Khám nhu cầu bán hàng (BANT)',
      en: 'Sales Discovery (BANT)',
    },
    description: {
      vi: 'Khung trao đổi nhanh giúp nắm đủ Ngân sách, Người quyết định, Nỗi đau hiện tại và Thời điểm triển khai.',
      en: 'Structured discovery call framework covering Budget, Authority, Need, and Timeline.',
    },
    cues: {
      vi: [
        'Ngân sách dự kiến và biên độ chi trả',
        'Người quyết định và quy trình duyệt mua',
        'Nỗi đau hiện tại và chi phí nếu chưa xử lý',
        'Thời điểm triển khai và mốc cần hoàn thành',
      ],
      en: [
        'Estimated budget and spending range',
        'Decision maker and buying approval process',
        'Current pain points and business impact',
        'Target implementation timeline and milestones',
      ],
    },
    headings: {
      vi: [
        'Bối cảnh & nhu cầu khách hàng',
        'Ngân sách & người quyết định',
        'Nỗi đau hiện tại & tiêu chí chọn giải pháp',
        'Thời điểm triển khai & bước tiếp theo',
      ],
      en: [
        'Customer context & needs',
        'Budget & authority',
        'Current pain points & evaluation criteria',
        'Implementation timeline & next steps',
      ],
    },
  },
  {
    id: 'quote_close',
    baseTemplate: 'customer',
    suggestedLinks: ['/$slug/quotes', '/$slug/sign/envelopes'],
    title: {
      vi: 'Chốt báo giá & điều khoản',
      en: 'Quote Close & Commercial Terms',
    },
    description: {
      vi: 'Rà soát rõ hạng mục, số lượng, chiết khấu, thuế VAT, điều khoản thanh toán và ngày ký bàn giao.',
      en: 'Review scope, quantities, discounts, VAT, payment schedule, and signing dates to close cleanly.',
    },
    cues: {
      vi: [
        'Hạng mục & số lượng chốt cuối cùng',
        'Chiết khấu và thuế VAT áp dụng',
        'Điều khoản thanh toán & tiến độ tạm ứng',
        'Ngày ký hợp đồng & lịch bàn giao',
      ],
      en: [
        'Final line items & quantities',
        'Discounts & applicable VAT',
        'Payment terms & deposit schedule',
        'Contract signing & handover date',
      ],
    },
    headings: {
      vi: [
        'Hạng mục & số lượng chốt',
        'Chiết khấu & thuế VAT',
        'Điều khoản thanh toán',
        'Ngày ký & lịch bàn giao',
      ],
      en: [
        'Confirmed items & quantities',
        'Discounts & VAT',
        'Payment terms',
        'Signing & handover schedule',
      ],
    },
  },
  {
    id: 'weekly_briefing',
    baseTemplate: 'briefing',
    suggestedLinks: ['/$slug/tasks', '/$slug/projects'],
    title: {
      vi: 'Họp giao ban tuần',
      en: 'Weekly Team Briefing',
    },
    description: {
      vi: 'Đi thẳng vào KPI tuần qua, điểm nghẽn cần gỡ, ưu tiên tuần tới và đề xuất cần quản lý duyệt.',
      en: 'Focused weekly check-in on last week KPIs, blockers, next week priorities, and approvals needed.',
    },
    cues: {
      vi: [
        'KPI tuần qua và kết quả đạt được',
        'Điểm nghẽn cần gỡ ngay trong tuần',
        'Ưu tiên trọng tâm tuần tới',
        'Đề xuất cần duyệt hoặc phối hợp liên phòng ban',
      ],
      en: [
        'Last week KPIs and delivered outcomes',
        'Blockers needing immediate resolution',
        'Top priorities for next week',
        'Proposals needing manager approval',
      ],
    },
    headings: {
      vi: [
        'KPI tuần qua',
        'Điểm nghẽn cần gỡ',
        'Ưu tiên tuần tới',
        'Đề xuất cần duyệt',
      ],
      en: [
        'Last week KPIs',
        'Blockers to resolve',
        'Next week priorities',
        'Proposals for approval',
      ],
    },
  },
  {
    id: 'hiring_interview',
    baseTemplate: 'one_on_one',
    suggestedLinks: ['/$slug/hr/recruiting'],
    title: {
      vi: 'Phỏng vấn tuyển dụng',
      en: 'Hiring Interview',
    },
    description: {
      vi: 'Đánh giá kinh nghiệm thực chiến, độ phù hợp văn hoá SME, mức lương kỳ vọng và kết luận vòng phỏng vấn.',
      en: 'Evaluate hands-on experience, SME culture fit, compensation expectations, and interview verdict.',
    },
    cues: {
      vi: [
        'Kinh nghiệm thực chiến và kết quả cụ thể đã làm',
        'Phù hợp văn hoá SME và tinh thần chủ động',
        'Mức lương kỳ vọng & ngày có thể nhận việc',
        'Kết luận vòng phỏng vấn & bước tiếp theo',
      ],
      en: [
        'Hands-on experience and measurable results',
        'SME culture fit and ownership mindset',
        'Expected compensation & earliest start date',
        'Interview verdict & next hiring step',
      ],
    },
    headings: {
      vi: [
        'Kinh nghiệm thực chiến',
        'Phù hợp văn hoá SME',
        'Mức lương & ngày nhận việc',
        'Kết luận vòng phỏng vấn',
      ],
      en: [
        'Hands-on experience',
        'SME culture fit',
        'Compensation & start date',
        'Interview conclusion',
      ],
    },
  },
  {
    id: 'project_handover',
    baseTemplate: 'supplier',
    suggestedLinks: ['/$slug/projects', '/$slug/sales-invoices'],
    title: {
      vi: 'Bàn giao dự án & nghiệm thu',
      en: 'Project Handover & Acceptance',
    },
    description: {
      vi: 'Đối chiếu hạng mục hoàn thành, biên bản nghiệm thu, phần tồn đọng bảo hành và đợt thanh toán cuối.',
      en: 'Confirm completed deliverables, acceptance sign-off, warranty defects, and final payment milestone.',
    },
    cues: {
      vi: [
        'Hạng mục hoàn thành và tài liệu bàn giao',
        'Biên bản nghiệm thu và người ký xác nhận',
        'Tồn đọng cần khắc phục và phạm vi bảo hành',
        'Đợt thanh toán cuối và lịch xuất hoá đơn',
      ],
      en: [
        'Completed deliverables and handover documents',
        'Acceptance report and authorized signer',
        'Open defects and warranty scope',
        'Final payment milestone and invoice timing',
      ],
    },
    headings: {
      vi: [
        'Hạng mục hoàn thành',
        'Biên bản nghiệm thu',
        'Tồn đọng & bảo hành',
        'Đợt thanh toán cuối',
      ],
      en: [
        'Completed deliverables',
        'Acceptance sign-off',
        'Open items & warranty',
        'Final payment milestone',
      ],
    },
  },
];

const BUILT_IN_BY_LOCALE: Readonly<Record<PlaybookLocale, readonly MeetingPlaybook[]>> = {
  vi: Object.freeze(
    BUILT_IN_PLAYBOOK_SPECS.map((spec) =>
      Object.freeze({
        id: spec.id,
        source: 'builtin' as const,
        title: spec.title.vi,
        description: spec.description.vi,
        baseTemplate: spec.baseTemplate,
        cues: Object.freeze([...spec.cues.vi]),
        headings: Object.freeze([...spec.headings.vi]),
        suggestedLinks: Object.freeze([...spec.suggestedLinks]),
      }),
    ),
  ),
  en: Object.freeze(
    BUILT_IN_PLAYBOOK_SPECS.map((spec) =>
      Object.freeze({
        id: spec.id,
        source: 'builtin' as const,
        title: spec.title.en,
        description: spec.description.en,
        baseTemplate: spec.baseTemplate,
        cues: Object.freeze([...spec.cues.en]),
        headings: Object.freeze([...spec.headings.en]),
        suggestedLinks: Object.freeze([...spec.suggestedLinks]),
      }),
    ),
  ),
};

export function resolvePlaybookLocale(rawLocale: string | null | undefined): PlaybookLocale {
  return typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim()) ? 'en' : 'vi';
}

export function getMeetingPlaybooksCopy(locale: PlaybookLocale): MeetingPlaybooksCopy {
  return MEETING_PLAYBOOKS_COPY[locale];
}

export function getBuiltInPlaybooks(locale: PlaybookLocale): readonly MeetingPlaybook[] {
  return BUILT_IN_BY_LOCALE[locale];
}

export function getPlaybookLinkLabel(path: PlaybookLinkPath, locale: PlaybookLocale): string {
  return PLAYBOOK_LINK_META[path].label[locale];
}

export function filterPlaybookLinksByModules(
  links: readonly PlaybookLinkPath[],
  modules: readonly string[] | null | undefined,
): PlaybookLinkPath[] {
  if (!Array.isArray(links) || links.length === 0) return [];
  const typedLinks: readonly PlaybookLinkPath[] = links;
  if (!Array.isArray(modules) || modules.length === 0) return [...typedLinks];
  const installed = new Set<string>(modules);
  return typedLinks.filter((path: PlaybookLinkPath) => {
    const req = PLAYBOOK_LINK_META[path].module;
    return req === 'kernel' || installed.has(req);
  });
}

export function matchDefaultPlaybookForTemplate(
  summaryTemplate: MeetingSummaryTemplate | string | null | undefined,
  playbooks: readonly MeetingPlaybook[],
): MeetingPlaybook | null {
  if (!Array.isArray(playbooks) || playbooks.length === 0) return null;
  if (typeof summaryTemplate !== 'string' || summaryTemplate.trim() === '') return null;
  const typedPlaybooks: readonly MeetingPlaybook[] = playbooks;
  return typedPlaybooks.find((p: MeetingPlaybook) => p.baseTemplate === summaryTemplate) ?? null;
}

function isStrippedCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function stripUnsafeChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const unit = raw.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (!isStrippedCodePoint(cp)) {
          out += raw.slice(i, i + 2);
        }
        i += 1;
      }
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) continue;
    if (!isStrippedCodePoint(unit)) out += raw[i];
  }
  return out;
}

function sanitizeInlineText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripUnsafeChars(raw.replace(/[\t\r\n]+/g, ' '))
    .normalize('NFC')
    .replace(/\u2014/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return '';
  return Array.from(cleaned).slice(0, maxCodePoints).join('').trim();
}

export function sanitizePlaybookScopeSegment(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeChars(raw)
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, SCOPE_SEGMENT_MAX);
}

/**
 * Builds the org+user-scoped localStorage key (`ludy:meetings:playbooks:<safeOrgSlug>:<safeUserId>`).
 * Fails closed (`null`) when either `orgSlug` or `userId` is missing.
 */
export function buildMeetingPlaybooksStorageKey(orgSlug: unknown, userId: unknown): string | null {
  const safeOrg = sanitizePlaybookScopeSegment(orgSlug);
  const safeUser = sanitizePlaybookScopeSegment(userId);
  if (safeOrg === '' || safeUser === '') return null;
  return `${PLAYBOOK_STORAGE_PREFIX}${safeOrg}:${safeUser}`;
}

function isBuiltInSummaryTemplate(raw: unknown): raw is BuiltInSummaryTemplate {
  return typeof raw === 'string' && (MEETING_SUMMARY_TEMPLATES as readonly string[]).includes(raw);
}

function isAllowedPlaybookLinkPath(raw: unknown): raw is PlaybookLinkPath {
  return typeof raw === 'string' && (PLAYBOOK_ALLOWED_LINK_PATHS as readonly string[]).includes(raw);
}

function sanitizeTextList(raw: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    const text = sanitizeInlineText(item, maxChars);
    if (text === '') continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function sanitizeLinkList(raw: unknown): PlaybookLinkPath[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<PlaybookLinkPath>();
  const out: PlaybookLinkPath[] = [];
  for (const item of raw) {
    if (out.length >= PLAYBOOK_LINKS_MAX) break;
    if (!isAllowedPlaybookLinkPath(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Parses multiline user input (one item per line) into sanitized unique entries within the given bounds. */
export function parsePlaybookLines(raw: string, maxItems: number, maxChars: number): string[] {
  if (typeof raw !== 'string') return [];
  return sanitizeTextList(raw.split(/\r?\n/), maxItems, maxChars);
}

function defaultStorage(): PlaybooksStorageLike | null {
  try {
    const store = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined;
    return store && typeof store.getItem === 'function' && typeof store.setItem === 'function' ? store : null;
  } catch {
    return null;
  }
}

const trackedStorageKeys = new Set<string>();

function sanitizeStoredPlaybook(raw: unknown): MeetingPlaybook | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = sanitizePlaybookScopeSegment(record.id);
  const title = sanitizeInlineText(record.title, PLAYBOOK_TITLE_MAX);
  if (id === '' || title === '') return null;
  if ((BUILT_IN_PLAYBOOK_IDS as readonly string[]).includes(id)) return null;
  if (!isBuiltInSummaryTemplate(record.baseTemplate)) return null;
  const cues = sanitizeTextList(record.cues, PLAYBOOK_CUES_MAX, PLAYBOOK_CUE_TEXT_MAX);
  if (cues.length < PLAYBOOK_CUES_MIN) return null;
  const headings = sanitizeTextList(record.headings, PLAYBOOK_HEADINGS_MAX, PLAYBOOK_HEADING_TEXT_MAX);
  if (headings.length < PLAYBOOK_HEADINGS_MIN) return null;
  const description = sanitizeInlineText(record.description, PLAYBOOK_DESCRIPTION_MAX);
  const suggestedLinks = sanitizeLinkList(record.suggestedLinks);
  const createdAt =
    typeof record.createdAt === 'string' && Number.isFinite(Date.parse(record.createdAt))
      ? record.createdAt
      : new Date(0).toISOString();
  const updatedAt =
    typeof record.updatedAt === 'string' && Number.isFinite(Date.parse(record.updatedAt))
      ? record.updatedAt
      : createdAt;

  return Object.freeze({
    id,
    source: 'custom' as const,
    title,
    description,
    baseTemplate: record.baseTemplate,
    cues: Object.freeze(cues),
    headings: Object.freeze(headings),
    suggestedLinks: Object.freeze(suggestedLinks),
    createdAt,
    updatedAt,
  });
}

/** Reads and defensively validates custom playbooks for `orgSlug` + `userId`. */
export function readCustomMeetingPlaybooks(
  orgSlug: unknown,
  userId: unknown,
  storage?: PlaybooksStorageLike | null,
): MeetingPlaybook[] {
  const key = buildMeetingPlaybooksStorageKey(orgSlug, userId);
  if (key === null) return [];
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return [];

  let raw: string | null = null;
  try {
    raw = store.getItem(key);
  } catch {
    return [];
  }
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  trackedStorageKeys.add(key);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const playbooks: MeetingPlaybook[] = [];
  for (const item of parsed) {
    if (playbooks.length >= CUSTOM_PLAYBOOKS_MAX) break;
    const pb = sanitizeStoredPlaybook(item);
    if (pb === null) continue;
    const titleKey = pb.title.toLowerCase();
    if (seenIds.has(pb.id) || seenTitles.has(titleKey)) continue;
    seenIds.add(pb.id);
    seenTitles.add(titleKey);
    playbooks.push(pb);
  }
  return playbooks;
}

function writeCustomMeetingPlaybooks(
  key: string,
  playbooks: readonly MeetingPlaybook[],
  storage?: PlaybooksStorageLike | null,
): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  const capped = playbooks.slice(0, CUSTOM_PLAYBOOKS_MAX);
  try {
    if (capped.length === 0 && typeof store.removeItem === 'function') {
      store.removeItem(key);
      trackedStorageKeys.delete(key);
    } else {
      store.setItem(key, JSON.stringify(capped));
      trackedStorageKeys.add(key);
    }
    return true;
  } catch {
    return false;
  }
}

function generatePlaybookId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `pb-${crypto.randomUUID()}`;
    }
  } catch {
    // Fall back to timestamp + random suffix below.
  }
  return `pb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function validClock(now?: Date | undefined): Date {
  return now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
}

/** Creates or updates a validated custom playbook (cap 12 per org+user). */
export function saveCustomMeetingPlaybook(params: {
  readonly orgSlug: unknown;
  readonly userId: unknown;
  readonly id?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly baseTemplate: BuiltInSummaryTemplate | string;
  readonly cues: readonly string[];
  readonly headings: readonly string[];
  readonly suggestedLinks?: readonly string[] | undefined;
  readonly now?: Date | undefined;
  readonly storage?: PlaybooksStorageLike | null | undefined;
}): SaveMeetingPlaybookResult {
  const key = buildMeetingPlaybooksStorageKey(params.orgSlug, params.userId);
  if (key === null) {
    return { ok: false, reason: 'missing_scope', playbooks: [] };
  }
  const existing = readCustomMeetingPlaybooks(params.orgSlug, params.userId, params.storage);
  const cleanTitle = sanitizeInlineText(params.title, PLAYBOOK_TITLE_MAX);
  if (cleanTitle === '') {
    return { ok: false, reason: 'empty_title', playbooks: existing };
  }
  if (!isBuiltInSummaryTemplate(params.baseTemplate)) {
    return { ok: false, reason: 'invalid_template', playbooks: existing };
  }
  const cues = sanitizeTextList(params.cues, PLAYBOOK_CUES_MAX, PLAYBOOK_CUE_TEXT_MAX);
  if (cues.length < PLAYBOOK_CUES_MIN) {
    return { ok: false, reason: 'invalid_cues', playbooks: existing };
  }
  const headings = sanitizeTextList(params.headings, PLAYBOOK_HEADINGS_MAX, PLAYBOOK_HEADING_TEXT_MAX);
  if (headings.length < PLAYBOOK_HEADINGS_MIN) {
    return { ok: false, reason: 'invalid_headings', playbooks: existing };
  }

  const editId = params.id ? sanitizePlaybookScopeSegment(params.id) : '';
  const editingIndex = editId !== '' ? existing.findIndex((p) => p.id === editId) : -1;
  if (
    existing.some(
      (p, idx) => idx !== editingIndex && p.title.toLowerCase() === cleanTitle.toLowerCase(),
    )
  ) {
    return { ok: false, reason: 'duplicate_title', playbooks: existing };
  }
  if (editingIndex < 0 && existing.length >= CUSTOM_PLAYBOOKS_MAX) {
    return { ok: false, reason: 'limit_reached', playbooks: existing };
  }

  const nowIso = validClock(params.now).toISOString();
  const prev = editingIndex >= 0 ? existing[editingIndex] : undefined;
  const playbook: MeetingPlaybook = Object.freeze({
    id: prev ? prev.id : generatePlaybookId(),
    source: 'custom' as const,
    title: cleanTitle,
    description: sanitizeInlineText(params.description ?? '', PLAYBOOK_DESCRIPTION_MAX),
    baseTemplate: params.baseTemplate,
    cues: Object.freeze(cues),
    headings: Object.freeze(headings),
    suggestedLinks: Object.freeze(sanitizeLinkList(params.suggestedLinks ?? [])),
    createdAt: prev?.createdAt ?? nowIso,
    updatedAt: nowIso,
  });

  const next =
    editingIndex >= 0
      ? existing.map((p, idx) => (idx === editingIndex ? playbook : p))
      : [...existing, playbook];
  const wrote = writeCustomMeetingPlaybooks(key, next, params.storage);
  if (!wrote) {
    return { ok: false, reason: 'storage_unavailable', playbooks: existing };
  }
  return { ok: true, playbook, playbooks: next };
}

/** Deletes a custom playbook by ID for `orgSlug` + `userId`, preserving existing items if storage write fails. */
export function deleteCustomMeetingPlaybook(
  orgSlug: unknown,
  userId: unknown,
  playbookId: string,
  storage?: PlaybooksStorageLike | null,
): DeleteMeetingPlaybookResult {
  const key = buildMeetingPlaybooksStorageKey(orgSlug, userId);
  if (key === null) return { ok: false, reason: 'missing_scope', playbooks: [] };
  const existing = readCustomMeetingPlaybooks(orgSlug, userId, storage);
  const next = existing.filter((p) => p.id !== playbookId);
  if (next.length === existing.length) return { ok: true, playbooks: existing };
  const wrote = writeCustomMeetingPlaybooks(key, next, storage);
  if (!wrote) {
    return { ok: false, reason: 'storage_unavailable', playbooks: existing };
  }
  return { ok: true, playbooks: next };
}

interface LiveRecordingPlaybookEntry {
  readonly scopeKey: string;
  readonly playbookId: string;
  readonly tickedCues: ReadonlySet<number>;
}

let liveRecordingPlaybookEntry: LiveRecordingPlaybookEntry | null = null;

function buildLiveRecordingPlaybookScopeKey(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
): string | null {
  const baseKey = buildMeetingPlaybooksStorageKey(orgSlug, userId);
  const safeMeetingId = sanitizePlaybookScopeSegment(meetingId);
  if (baseKey === null || safeMeetingId === '') return null;
  return `${baseKey}:${safeMeetingId}`;
}

/**
 * Reads in-memory live recording playbook selection & ticked cues scoped to orgSlug + userId + meetingId.
 * Keeps checklist state intact when navigating away from /meetings/record during an active recording.
 */
export function getLiveRecordingPlaybookState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
): { readonly playbookId: string; readonly tickedCues: ReadonlySet<number> } | null {
  const key = buildLiveRecordingPlaybookScopeKey(orgSlug, userId, meetingId);
  if (key === null || liveRecordingPlaybookEntry === null || liveRecordingPlaybookEntry.scopeKey !== key) {
    return null;
  }
  return {
    playbookId: liveRecordingPlaybookEntry.playbookId,
    tickedCues: new Set(liveRecordingPlaybookEntry.tickedCues),
  };
}

/** Saves or clears in-memory live recording playbook state for the active orgSlug + userId + meetingId. */
export function setLiveRecordingPlaybookState(
  orgSlug: unknown,
  userId: unknown,
  meetingId: unknown,
  state: { readonly playbookId: string; readonly tickedCues: ReadonlySet<number> } | null,
): void {
  const key = buildLiveRecordingPlaybookScopeKey(orgSlug, userId, meetingId);
  if (key === null || state === null || state.playbookId.trim() === '') {
    if (key === null || liveRecordingPlaybookEntry?.scopeKey === key) {
      liveRecordingPlaybookEntry = null;
    }
    return;
  }
  liveRecordingPlaybookEntry = {
    scopeKey: key,
    playbookId: state.playbookId,
    tickedCues: new Set(state.tickedCues),
  };
}

/** Clears the in-memory live recording playbook checklist state (called on meeting change, org switch, and sign-out). */
export function clearLiveRecordingPlaybookState(): void {
  liveRecordingPlaybookEntry = null;
}

/**
 * Evicts every `ludy:meetings:playbooks:*` entry from localStorage (called synchronously on sign-out).
 * Snapshots matching keys before removal so index shifting never skips an entry.
 */
export function clearAllMeetingPlaybooks(storage?: PlaybooksStorageLike | null): number {
  clearLiveRecordingPlaybookState();
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store || typeof store.removeItem !== 'function') {
    trackedStorageKeys.clear();
    return 0;
  }
  const toRemove = new Set<string>(trackedStorageKeys);
  try {
    if (typeof store.length === 'number' && typeof store.key === 'function') {
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (typeof k === 'string' && k.startsWith(PLAYBOOK_STORAGE_PREFIX)) {
          toRemove.add(k);
        }
      }
    }
  } catch {
    // Fall back to tracked keys when storage enumeration throws.
  }
  let removed = 0;
  for (const k of toRemove) {
    try {
      let existed = true;
      if (typeof store.getItem === 'function') {
        try {
          existed = store.getItem(k) !== null;
        } catch {
          existed = true;
        }
      }
      store.removeItem(k);
      if (existed) removed += 1;
    } catch {
      // Ignore storage errors during sign-out teardown.
    }
  }
  trackedStorageKeys.clear();
  return removed;
}

/**
 * Subscribes a mounted playbook UI to sign-out events so in-memory custom playbooks reset
 * immediately alongside synchronous storage eviction in `defaultSignedOutCleanup` and `signOut`.
 */
export function subscribeMeetingPlaybooksSignOut(
  onSignedOut: () => void,
  options?: {
    readonly subscribeSignedOut?: ((cb: () => void) => () => void) | undefined;
    readonly loadSubscriber?: (() => Promise<((cb: () => void) => () => void) | null | undefined>) | undefined;
    readonly storage?: PlaybooksStorageLike | null | undefined;
  },
): () => void {
  let active = true;
  let unsubscribe: (() => void) | null = null;
  const handleSignedOut = () => {
    clearAllMeetingPlaybooks(options?.storage);
    onSignedOut();
  };

  if (typeof options?.subscribeSignedOut === 'function') {
    unsubscribe = options.subscribeSignedOut(handleSignedOut);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }

  if (typeof window === 'undefined' || typeof options?.loadSubscriber !== 'function') {
    return () => {
      active = false;
    };
  }

  void options
    .loadSubscriber()
    .then((subscribe) => {
      if (!active || typeof subscribe !== 'function') return;
      unsubscribe = subscribe(handleSignedOut);
    })
    .catch(() => {
      // Ignore partial module mocks in isolated tests.
    });

  return () => {
    active = false;
    unsubscribe?.();
  };
}

function toTickedSet(ticked: ReadonlySet<number> | readonly number[] | undefined): ReadonlySet<number> {
  if (!ticked) return new Set<number>();
  return ticked instanceof Set ? ticked : new Set<number>(ticked);
}

/**
 * Formats a clean, structured Markdown / plain-text notes outline showing ticked/unticked checklist cues
 * and structured headings. Works 100% with AI off.
 */
export function formatPlaybookOutline(params: {
  readonly playbook: MeetingPlaybook;
  readonly meetingTitle?: string | null | undefined;
  readonly tickedCueIndexes?: ReadonlySet<number> | readonly number[] | undefined;
  readonly locale: PlaybookLocale;
}): string {
  const { playbook, locale } = params;
  const copy = getMeetingPlaybooksCopy(locale);
  const safeMeetingTitle = sanitizeInlineText(params.meetingTitle ?? '', 120);
  const safePlaybookTitle = sanitizeInlineText(playbook.title, PLAYBOOK_TITLE_MAX) || 'Playbook';
  const ticked = toTickedSet(params.tickedCueIndexes);
  const headerLine =
    safeMeetingTitle !== '' ? `# ${safeMeetingTitle} (${safePlaybookTitle})` : `# ${safePlaybookTitle}`;
  const templateName = copy.templateNames[playbook.baseTemplate];
  const lines: string[] = [
    headerLine,
    `${copy.baseTemplatePrefix}: ${templateName}`,
    '',
    `## ${copy.cuesHeading}`,
  ];

  playbook.cues.forEach((cue, idx) => {
    const cleanCue = sanitizeInlineText(cue, PLAYBOOK_CUE_TEXT_MAX);
    if (cleanCue === '') return;
    const mark = ticked.has(idx) ? 'x' : ' ';
    lines.push(`- [${mark}] ${cleanCue}`);
  });

  lines.push('', `## ${copy.headingsHeading}`);
  for (const heading of playbook.headings) {
    const cleanHeading = sanitizeInlineText(heading, PLAYBOOK_HEADING_TEXT_MAX);
    if (cleanHeading === '') continue;
    lines.push(`### ${cleanHeading}`, '- ');
  }

  const baseSections = SUMMARY_TEMPLATE_SECTIONS[playbook.baseTemplate];
  if (baseSections.length > 0 && playbook.source === 'custom') {
    const baseLabel = locale === 'vi' ? 'Mục mẫu biên bản gốc' : 'Base summary template sections';
    lines.push('', `<!-- ${baseLabel}: ${baseSections.map((s) => s.title).join(', ')} -->`);
  }

  return lines.join('\n').trim();
}

function truncateByCharsAndUtf8Bytes(text: string, maxChars: number, maxBytes: number): string {
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const cp of text) {
    const cpBytes = encoder ? encoder.encode(cp).length : cp.length * 3;
    if (chars + 1 > maxChars || bytes + cpBytes > maxBytes) break;
    out += cp;
    chars += 1;
    bytes += cpBytes;
  }
  return out.trimEnd();
}

/**
 * Builds a bounded, ADR-0047-safe and prompt-injection-safe Vy prompt for a meeting playbook.
 * Never embeds unpublished `draftSummary` (ADR-0047) or raw untrusted `publishedSummary` prose
 * directly into the auto-submitted Vy drawer prompt; uses only the playbook structure and
 * cues, noting whether published minutes exist so Vy reads them through governed tools.
 */
export function buildPlaybookVyPrompt(params: {
  readonly playbook: MeetingPlaybook;
  readonly meetingTitle?: string | null | undefined;
  readonly publishedSummary?: string | null | undefined;
  readonly draftSummary?: string | null | undefined;
  readonly isRecorder: boolean;
  readonly tickedCueIndexes?: ReadonlySet<number> | readonly number[] | undefined;
  readonly locale: PlaybookLocale;
}): string {
  const { playbook, locale } = params;
  const safeTitle = sanitizeInlineText(params.meetingTitle ?? '', 90);
  const safePlaybook = sanitizeInlineText(playbook.title, PLAYBOOK_TITLE_MAX);
  const hasPublishedSummary = sanitizeInlineText(params.publishedSummary ?? '', 16) !== '';

  const ticked = toTickedSet(params.tickedCueIndexes);
  const headingPreview = truncateByCharsAndUtf8Bytes(
    playbook.headings
      .slice(0, 6)
      .map((h) => sanitizeInlineText(h, 55))
      .filter((h) => h !== '')
      .join(', '),
    220,
    560,
  );
  const cuePreview = truncateByCharsAndUtf8Bytes(
    playbook.cues
      .slice(0, 6)
      .map((cue, idx) => `${ticked.has(idx) ? '[x]' : '[ ]'} ${sanitizeInlineText(cue, 60)}`)
      .join('; '),
    300,
    760,
  );

  const parts: string[] = [];
  if (locale === 'vi') {
    const action = hasPublishedSummary
      ? 'hãy rà soát biên bản đã công bố và sắp xếp ghi chú theo các mục'
      : 'hãy chuẩn bị khung ghi chú theo các mục';
    parts.push(
      safeTitle !== ''
        ? `Dựa trên playbook "${safePlaybook}" cho cuộc họp "${safeTitle}", ${action}: ${headingPreview}.`
        : `Dựa trên playbook "${safePlaybook}", ${action}: ${headingPreview}.`,
    );
    if (cuePreview !== '') parts.push(`Checklist: ${cuePreview}.`);
  } else {
    const action = hasPublishedSummary
      ? 'review the published minutes and organize takeaways under'
      : 'prepare a structured note outline under';
    parts.push(
      safeTitle !== ''
        ? `Using playbook "${safePlaybook}" for meeting "${safeTitle}", ${action}: ${headingPreview}.`
        : `Using playbook "${safePlaybook}", ${action}: ${headingPreview}.`,
    );
    if (cuePreview !== '') parts.push(`Checklist: ${cuePreview}.`);
  }

  return truncateByCharsAndUtf8Bytes(
    parts.join(' '),
    PLAYBOOK_VY_PROMPT_MAX_CHARS,
    PLAYBOOK_VY_PROMPT_MAX_BYTES,
  );
}
