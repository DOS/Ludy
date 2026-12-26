// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 3 (#11828): Read-only caller-RLS source query for Metered @Vy BOQ Starter and
// Line-Level Variance / Batch Re-Tagging Advisor.
// Manager-only RBAC (assertCanManage), zero DB writes, bounded scans (project scope/milestones,
// BOQ variance lines from loadProjectBudgetLineVarianceSummary, up to 50 recent untagged items
// across expenses/materials/work orders/cash advances), strips all PII (emails, phones, tax codes,
// bank numbers, person names) BEFORE leaving the module, and computes deterministic VI/EN starter
// BOQ rows, variance flags, keyword re-tag candidates, and recommended actions using decimal.js.
import { sql } from 'kysely';
import {
  PROJECT_BOQ_ADVISOR_STARTER_ROWS_MAX,
  PROJECT_BOQ_ADVISOR_UNTAGGED_SCAN_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  zProjectBoqAdvisorInput,
  type ProjectBoqAdvisorFlagCode,
  type ProjectBoqAdvisorMetrics,
  type ProjectBoqAdvisorMode,
  type ProjectBoqAdvisorRecommendedAction,
  type ProjectBoqAdvisorRetagSuggestion,
  type ProjectBoqAdvisorStarterRow,
  type ProjectBoqAdvisorVarianceFlag,
  type ProjectBudgetLineAssignKind,
  type ProjectBudgetLineCategoryContract,
  type ProjectBudgetLineVarianceItem,
  type ProjectBudgetLineVarianceStatus,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { loadProjectBudgetLineVarianceSummary } from './budget-lines.ts';
import { computeAdvanceOpenRemaining } from './cash-advances.ts';
import { toDateString } from './expenses.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, assertCanManage, loadProject, userOf } from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const MILESTONE_SCAN_MAX = 15;
const TASK_SCAN_MAX = 20;

export interface ProjectBoqAdvisorLineSnapshot {
  id: string;
  code: string;
  name: string;
  category: ProjectBudgetLineCategoryContract;
  status: 'active' | 'locked';
  plannedAmount: string;
  revisedAmount: string;
  actualAmount: string;
  committedAmount: string;
  totalExposureAmount: string;
  remainingAmount: string;
  exposureUtilizationPct: string | null;
  alertThresholdPct: number;
  varianceStatus: ProjectBudgetLineVarianceStatus;
}

export interface ProjectBoqAdvisorUntaggedItem {
  itemKind: ProjectBudgetLineAssignKind;
  itemId: string;
  itemLabel: string;
  categoryHint: string | null;
  amount: string;
  date: string;
}

export interface ProjectBoqAdvisorInputsSource {
  projectId: string;
  projectName: string;
  projectDescription: string | null;
  mode: ProjectBoqAdvisorMode;
  asOfDate: string;
  locale: 'vi' | 'en';
  truncated: boolean;
  milestoneNames: string[];
  taskTitles: string[];
  existingLineCodes: string[];
  metrics: ProjectBoqAdvisorMetrics;
  flags: ProjectBoqAdvisorVarianceFlag[];
  budgetLines: ProjectBoqAdvisorLineSnapshot[];
  untaggedItems: ProjectBoqAdvisorUntaggedItem[];
  deterministicStarterRows: ProjectBoqAdvisorStarterRow[];
  deterministicRetagSuggestions: ProjectBoqAdvisorRetagSuggestion[];
  deterministicRecommendedActions: ProjectBoqAdvisorRecommendedAction[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawUntaggedRow {
  item_kind: string;
  item_id: string;
  raw_label: string;
  category_hint: string | null;
  amount_raw: string;
  settled_expense_amount: string | null;
  returned_cash_amount: string | null;
  overspend_reimbursed_amount: string | null;
  item_status: string | null;
  item_date: Date | string;
}

const STEALTH_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const EMAIL_RE =
  /(?:mailto:\s*)?(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;
const OBFUSCATED_EMAIL_RE =
  /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\))\s*[a-z0-9.-]+\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\))\s*[a-z]{2,}\b/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>'")]+/gi;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TAX_CODE_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:MST|mã\s+số\s+thuế|ma\s+so\s+thue|tax\s+code|taxCode|tax_code|TIN)\s*(?:[:#.-]\s*|\s+)\d{10}(?:-\d{3})?(?![\p{L}\p{N}-])/giu;
const TAX_CODE_BRANCH_RE = /(?<![\p{L}\p{N}-])\d{10}-\d{3}(?![\p{L}\p{N}-])/gu;
const BANK_CONTEXT_RE =
  /(?<![\p{L}\p{N}])(?:STK|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang|TKNH|bank\s+account(?:\s+(?:no\.?|number))?|account\s+(?:no\.?|number)|acct\.?|IBAN)\s*(?:[:#.-]\s*|\s+)\d(?:[ -]?\d){7,19}(?![\p{L}\p{N}-])/giu;
const VN_PHONE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)|\+84|84|0)[ .-]?(?:(?:3|5|7|8|9)\d(?:[ .-]?\d){7}|2\d(?:[ .-]?\d){7,9})(?![\p{L}\p{N}-]|\.\d)/gu;
const INTL_PHONE_RE =
  /(?<![\p{L}\p{N}])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)(?![\p{L}\p{N}])/gu;
const STANDALONE_LEADING_ZERO_TAX_RE = /(?<![\p{L}\p{N}.-])0\d{9}(?![\p{L}\p{N}-]|\.\d)/gu;
const PERSON_LABEL_RE =
  /(?<![\p{L}\p{N}])(?:người\s+nhận|nguoi\s+nhan|người\s+liên\s+hệ|nguoi\s+lien\s+he|liên\s+hệ|lien\s+he|nhân\s+sự|nhan\s+su|khách\s+hàng|khach\s+hang|contact|recipient|assignee)\s*[:-]\s*[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const HONORIFIC_PERSON_RE =
  /(?<![\p{L}\p{N}])(?:Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Anh|Chị|Chi(?!\s+Ph[íi](?![\p{L}]))|Ông|Ong|Bà|Ba)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,3}/gu;
const VN_FULL_NAME_RE =
  /(?<![\p{L}\p{N}])(?:Nguyễn|Nguyen|Trần|Tran|Lê|Le|Phạm|Pham|Hoàng|Hoang|Huỳnh|Huynh|Phan|Vũ|Vu|Võ|Vo|Đặng|Dang|Bùi|Bui|Đỗ|Do|Hồ|Ho|Ngô|Ngo|Dương|Duong|Lý|Ly)\s+[\p{Lu}][\p{L}]+(?:\s+[\p{Lu}][\p{L}]+){1,2}(?![\p{L}\p{N}])/gu;
const REDACTED_MULTI_RE = /(?:\[REDACTED\]\s*){2,}/g;

/** Strips emails, phones, tax codes, bank numbers, URLs, UUIDs, and person names before leaving module. */
export function stripBoqAdvisorPii(raw: string | null | undefined, maxLen = 160): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replaceAll('\u0000', '')
    .replace(STEALTH_RE, '')
    .replace(EM_EN_DASH_RE, '-')
    .replace(EMAIL_RE, '[REDACTED]')
    .replace(OBFUSCATED_EMAIL_RE, '[REDACTED]')
    .replace(URL_RE, '[REDACTED]')
    .replace(UUID_RE, '[REDACTED]')
    .replace(TAX_CODE_CONTEXT_RE, '[REDACTED]')
    .replace(TAX_CODE_BRANCH_RE, '[REDACTED]')
    .replace(BANK_CONTEXT_RE, '[REDACTED]')
    .replace(VN_PHONE_RE, '[REDACTED]')
    .replace(INTL_PHONE_RE, '[REDACTED]')
    .replace(STANDALONE_LEADING_ZERO_TAX_RE, '[REDACTED]')
    .replace(PERSON_LABEL_RE, '[REDACTED]')
    .replace(HONORIFIC_PERSON_RE, '[REDACTED]')
    .replace(VN_FULL_NAME_RE, '[REDACTED]')
    .replace(REDACTED_MULTI_RE, '[REDACTED] ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxLen).join('').trim();
}

function formatMoney4(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.0000' : rounded.toFixed(4);
}

function normalizeFold(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP_WORDS = new Set([
  'va',
  'cua',
  'cho',
  'cac',
  'theo',
  'du',
  'an',
  'chi',
  'phi',
  'hang',
  'muc',
  'thanh',
  'toan',
  'mua',
  'tam',
  'ung',
  'phieu',
  'xuat',
  'the',
  'and',
  'for',
  'with',
  'project',
  'cost',
  'fee',
  'line',
  'boq',
  'redacted',
]);

function extractTokens(raw: string): string[] {
  const folded = normalizeFold(raw);
  if (!folded) return [];
  return folded
    .split(' ')
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok) && !/^\d+$/.test(tok));
}

const CATEGORY_KEYWORDS: Record<ProjectBudgetLineCategoryContract, readonly string[]> = {
  materials: [
    'vat tu',
    'nguyen vat lieu',
    'thep',
    'sat',
    'xi mang',
    'gach',
    'cat',
    'da xay dung',
    'da op lat',
    'da granite',
    'go',
    'son',
    'mica',
    'nhom',
    'kinh',
    'cap dien',
    'ong nuoc',
    'material',
    'materials',
    'supply',
    'supplies',
    'hardware',
    'cable',
    'steel',
    'cement',
    'wood',
    'paint',
  ],
  subcontractor: [
    'thau phu',
    'nha thau',
    'thi cong',
    'lap dat',
    'gia cong',
    'ctv',
    'freelancer',
    'outsource',
    'subcontractor',
    'contractor',
    'installation',
    'vendor',
    'agency',
  ],
  labor: [
    'nhan cong',
    'luong',
    'tho',
    'ky su',
    'giam sat',
    'cong nhat',
    'labor',
    'labour',
    'engineer',
    'staff',
    'manpower',
    'crew',
    'design',
    'thiet ke',
  ],
  equipment: [
    'thiet bi',
    'may moc',
    'thue may',
    'gian giao',
    'cau',
    'xe nang',
    'am thanh',
    'anh sang',
    'man hinh',
    'equipment',
    'machinery',
    'rental',
    'scaffolding',
    'rigging',
    'tool',
  ],
  travel: [
    'di lai',
    'cong tac',
    've may bay',
    'khach san',
    'xang xe',
    'van chuyen',
    'giao hang',
    'taxi',
    'grab',
    'travel',
    'flight',
    'hotel',
    'transport',
    'shipping',
    'logistics',
    'fuel',
  ],
  software: [
    'phan mem',
    'ban quyen',
    'may chu',
    'server',
    'cloud',
    'domain',
    'hosting',
    'saas',
    'api',
    'software',
    'license',
    'subscription',
    'aws',
    'gcp',
    'vercel',
    'figma',
  ],
  overhead: [
    'quan ly',
    'van phong',
    'du phong',
    'bao hiem',
    'giay phep',
    'kiem dinh',
    'an toan',
    'overhead',
    'admin',
    'contingency',
    'permit',
    'insurance',
    'management',
    'misc',
  ],
  other: ['khac', 'phat sinh', 'other', 'general'],
};

function inferCategoryFromText(text: string): ProjectBudgetLineCategoryContract | null {
  const folded = normalizeFold(text);
  if (!folded) return null;
  const padded = ` ${folded} `;
  let bestCat: ProjectBudgetLineCategoryContract | null = null;
  let bestHits = 0;
  for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS) as Array<
    [ProjectBudgetLineCategoryContract, readonly string[]]
  >) {
    if (cat === 'other') continue;
    let hits = 0;
    for (const kw of keywords) {
      if (padded.includes(` ${kw} `)) hits += 1;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestCat = cat;
    }
  }
  return bestCat;
}

function mapExpenseCategoryHint(raw: string | null): ProjectBudgetLineCategoryContract | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'materials' || lower === 'material' || lower === 'supplies') return 'materials';
  if (lower === 'subcontractor' || lower === 'contractor' || lower === 'vendor') return 'subcontractor';
  if (lower === 'labor' || lower === 'labour') return 'labor';
  if (lower === 'equipment' || lower === 'hardware') return 'equipment';
  if (lower === 'travel' || lower === 'logistics' || lower === 'transport') return 'travel';
  if (lower === 'software' || lower === 'cloud' || lower === 'saas') return 'software';
  if (lower === 'overhead' || lower === 'admin' || lower === 'general') return 'overhead';
  // Return null for 'other' so keyword inference from expense title runs first.
  if (lower === 'other') return null;
  return inferCategoryFromText(lower);
}

interface StarterTemplateLine {
  category: ProjectBudgetLineCategoryContract;
  weightPct: number;
  nameVi: string;
  nameEn: string;
  unitVi: string;
  unitEn: string;
  rationaleVi: string;
  rationaleEn: string;
}

function detectDomainTemplate(scopeText: string): readonly StarterTemplateLine[] {
  const folded = normalizeFold(scopeText);
  const padded = ` ${folded} `;
  const hasAnyPhrase = (phrases: readonly string[]) =>
    phrases.some((p) => padded.includes(` ${p} `));
  const isConstruction = hasAnyPhrase([
    'thi cong',
    'noi that',
    'xay dung',
    'gian hang',
    'cai tao',
    'nha xuong',
    'dien nuoc',
    'mep',
    'fit out',
    'interior',
    'construction',
    'renovation',
    'booth',
  ]);
  const isSoftware = hasAnyPhrase([
    'phan mem',
    'website',
    'web',
    'app',
    'mobile',
    'erp',
    'crm',
    'api',
    'he thong',
    'tich hop',
    'software',
    'platform',
    'saas',
    'portal',
    'digital',
  ]);
  const isEvent = hasAnyPhrase([
    'su kien',
    'event',
    'hoi nghi',
    'trien lam',
    'activation',
    'quay phim',
    'san xuat video',
    'marketing',
    'campaign',
    'production',
  ]);

  if (isConstruction) {
    return [
      {
        category: 'materials',
        weightPct: 40,
        nameVi: 'Vật tư thi công chính',
        nameEn: 'Primary construction and fit-out materials',
        unitVi: 'gói',
        unitEn: 'lot',
        rationaleVi: 'Nhóm chi phí vật tư chính chiếm tỷ trọng lớn nhất trong dự án thi công.',
        rationaleEn: 'Primary materials account for the largest share of fit-out and construction cost.',
      },
      {
        category: 'subcontractor',
        weightPct: 30,
        nameVi: 'Thầu phụ thi công và lắp đặt',
        nameEn: 'Subcontractor fabrication and installation',
        unitVi: 'gói',
        unitEn: 'package',
        rationaleVi: 'Tách riêng chi phí thầu phụ để kiểm soát nghiệm thu và cam kết lệnh giao việc.',
        rationaleEn: 'Separates subcontractor packages to track work orders and acceptance milestones.',
      },
      {
        category: 'equipment',
        weightPct: 12,
        nameVi: 'Thuê thiết bị và vận chuyển công trình',
        nameEn: 'Site equipment rental and logistics',
        unitVi: 'đợt',
        unitEn: 'batch',
        rationaleVi: 'Theo dõi chi phí thuê máy móc, giàn giáo và vận chuyển vật tư đến công trình.',
        rationaleEn: 'Tracks equipment rental, scaffolding, and site delivery logistics.',
      },
      {
        category: 'labor',
        weightPct: 10,
        nameVi: 'Nhân công giám sát và triển khai nội bộ',
        nameEn: 'Internal supervision and site labor',
        unitVi: 'ngày công',
        unitEn: 'man-day',
        rationaleVi: 'Ghi nhận chi phí giám sát kỹ thuật và nhân công trực tiếp tại dự án.',
        rationaleEn: 'Covers technical supervision and internal crew hours.',
      },
      {
        category: 'overhead',
        weightPct: 8,
        nameVi: 'Chi phí quản lý và dự phòng phát sinh',
        nameEn: 'Project overhead and contingency reserve',
        unitVi: 'gói',
        unitEn: 'reserve',
        rationaleVi: 'Dự phòng chi phí phát sinh, an toàn lao động và thủ tục nghiệm thu.',
        rationaleEn: 'Buffers minor site variations, safety compliance, and handover paperwork.',
      },
    ];
  }

  if (isSoftware) {
    return [
      {
        category: 'labor',
        weightPct: 50,
        nameVi: 'Nhân sự kỹ thuật và thiết kế sản phẩm',
        nameEn: 'Engineering and product design labor',
        unitVi: 'giờ',
        unitEn: 'hour',
        rationaleVi: 'Chi phí nhân sự nội bộ chiếm phần lớn ngân sách dự án phần mềm.',
        rationaleEn: 'Core engineering and design effort represents the primary software delivery cost.',
      },
      {
        category: 'subcontractor',
        weightPct: 20,
        nameVi: 'Chuyên gia thuê ngoài và kiểm thử',
        nameEn: 'External specialists and QA contractors',
        unitVi: 'gói',
        unitEn: 'package',
        rationaleVi: 'Quản lý các lệnh giao việc cho cộng tác viên thiết kế, bảo mật hoặc kiểm thử.',
        rationaleEn: 'Tracks external specialist work orders for design, QA, or integrations.',
      },
      {
        category: 'software',
        weightPct: 15,
        nameVi: 'Hạ tầng đám mây và bản quyền phần mềm',
        nameEn: 'Cloud infrastructure and software licenses',
        unitVi: 'tháng',
        unitEn: 'month',
        rationaleVi: 'Tách riêng chi phí máy chủ, API và công cụ bản quyền phục vụ dự án.',
        rationaleEn: 'Isolates hosting, cloud compute, API usage, and licensed tools.',
      },
      {
        category: 'overhead',
        weightPct: 15,
        nameVi: 'Quản lý dự án và dự phòng rủi ro',
        nameEn: 'Project management and contingency',
        unitVi: 'gói',
        unitEn: 'reserve',
        rationaleVi: 'Bao gồm quản lý bàn giao, đào tạo và dự phòng điều chỉnh phạm vi nhỏ.',
        rationaleEn: 'Covers delivery management, training, and minor scope contingency.',
      },
    ];
  }

  if (isEvent) {
    return [
      {
        category: 'subcontractor',
        weightPct: 35,
        nameVi: 'Sản xuất và nhà cung cấp triển khai',
        nameEn: 'Production and execution vendors',
        unitVi: 'gói',
        unitEn: 'package',
        rationaleVi: 'Kiểm soát chi phí đối tác sản xuất, dàn dựng và vận hành sự kiện.',
        rationaleEn: 'Controls staging, production, and execution vendor commitments.',
      },
      {
        category: 'equipment',
        weightPct: 25,
        nameVi: 'Thuê thiết bị âm thanh ánh sáng',
        nameEn: 'Audio-visual and equipment rental',
        unitVi: 'ngày',
        unitEn: 'day',
        rationaleVi: 'Tách riêng chi phí thuê thiết bị kỹ thuật để dễ đối chiếu báo giá.',
        rationaleEn: 'Separates AV and technical rental quotes for clean variance tracking.',
      },
      {
        category: 'materials',
        weightPct: 20,
        nameVi: 'In ấn và vật phẩm triển khai',
        nameEn: 'Printing and physical collateral materials',
        unitVi: 'bộ',
        unitEn: 'set',
        rationaleVi: 'Theo dõi vật tư in ấn, quà tặng và vật phẩm trưng bày.',
        rationaleEn: 'Tracks printed collateral, signage, and display materials.',
      },
      {
        category: 'travel',
        weightPct: 10,
        nameVi: 'Vận chuyển và di chuyển đội ngũ',
        nameEn: 'Logistics and crew travel',
        unitVi: 'chuyến',
        unitEn: 'trip',
        rationaleVi: 'Ghi nhận chi phí vận chuyển thiết bị và đi lại cho nhân sự hiện trường.',
        rationaleEn: 'Tracks equipment freight and on-site team travel.',
      },
      {
        category: 'overhead',
        weightPct: 10,
        nameVi: 'Điều phối và dự phòng hiện trường',
        nameEn: 'Coordination and on-site contingency',
        unitVi: 'gói',
        unitEn: 'reserve',
        rationaleVi: 'Dự phòng chi phí phát sinh nhanh trong quá trình chạy chương trình.',
        rationaleEn: 'Buffers urgent on-site expenses during live execution.',
      },
    ];
  }

  return [
    {
      category: 'materials',
      weightPct: 30,
      nameVi: 'Vật tư và hàng hóa phục vụ dự án',
      nameEn: 'Project materials and consumables',
      unitVi: 'gói',
      unitEn: 'lot',
      rationaleVi: 'Theo dõi chi phí vật tư trực tiếp xuất dùng cho dự án.',
      rationaleEn: 'Tracks direct materials and consumables issued to the project.',
    },
    {
      category: 'subcontractor',
      weightPct: 25,
      nameVi: 'Dịch vụ thuê ngoài và thầu phụ',
      nameEn: 'Subcontractors and external services',
      unitVi: 'gói',
      unitEn: 'package',
      rationaleVi: 'Tách riêng các lệnh giao việc thuê ngoài để đối chiếu nghiệm thu.',
      rationaleEn: 'Isolates subcontractor work orders for milestone acceptance control.',
    },
    {
      category: 'labor',
      weightPct: 25,
      nameVi: 'Nhân công triển khai trực tiếp',
      nameEn: 'Direct delivery labor',
      unitVi: 'giờ',
      unitEn: 'hour',
      rationaleVi: 'Phân bổ ngân sách nhân công cho đội ngũ triển khai chính.',
      rationaleEn: 'Allocates budget for direct delivery team effort.',
    },
    {
      category: 'travel',
      weightPct: 10,
      nameVi: 'Chi phí di chuyển và vận chuyển',
      nameEn: 'Travel and delivery logistics',
      unitVi: 'chuyến',
      unitEn: 'trip',
      rationaleVi: 'Gom nhóm chi phí đi lại, công tác và vận chuyển hàng hóa.',
      rationaleEn: 'Groups business travel, transport, and site delivery costs.',
    },
    {
      category: 'overhead',
      weightPct: 10,
      nameVi: 'Chi phí quản lý và dự phòng',
      nameEn: 'Overhead and contingency reserve',
      unitVi: 'gói',
      unitEn: 'reserve',
      rationaleVi: 'Dự phòng các khoản chi phí chung và phát sinh trong giới hạn ngân sách.',
      rationaleEn: 'Provides reserve for shared admin costs and minor variations.',
    },
  ];
}

function nextFreeBoqCode(existingLower: Set<string>, startNum: number): { code: string; nextNum: number } {
  let n = startNum;
  while (n < 999) {
    const candidate = `BOQ-${String(n).padStart(2, '0')}`;
    if (!existingLower.has(candidate.toLowerCase())) {
      existingLower.add(candidate.toLowerCase());
      return { code: candidate, nextNum: n + 1 };
    }
    n += 1;
  }
  const fallback = `BOQ-${Date.now() % 100000}`;
  existingLower.add(fallback.toLowerCase());
  return { code: fallback, nextNum: n + 1 };
}

function splitBudgetByWeights(
  totalBudgetDec: InstanceType<typeof Decimal> | null,
  weights: readonly number[],
  currency: 'VND' | 'USD' | 'EUR',
): string[] {
  if (weights.length === 0) return [];
  if (totalBudgetDec === null || totalBudgetDec.lessThanOrEqualTo(ZERO)) {
    return weights.map(() => '0.0000');
  }
  const decimals = currency === 'VND' ? 0 : 2;
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) return weights.map(() => '0.0000');

  const allocated: Array<InstanceType<typeof Decimal>> = [];
  let sum = ZERO;
  for (let i = 0; i < weights.length; i += 1) {
    if (i === weights.length - 1) {
      const remainder = Decimal.max(ZERO, totalBudgetDec.minus(sum));
      allocated.push(remainder);
    } else {
      const share = totalBudgetDec
        .mul(weights[i]!)
        .div(totalWeight)
        .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
      const bounded = Decimal.min(share, Decimal.max(ZERO, totalBudgetDec.minus(sum)));
      allocated.push(bounded);
      sum = sum.plus(bounded);
    }
  }
  return allocated.map((v) => formatMoney4(v));
}

function buildDeterministicStarterRows(args: {
  locale: 'vi' | 'en';
  projectName: string;
  projectDescription: string | null;
  milestoneNames: readonly string[];
  taskTitles: readonly string[];
  existingLineCodes: readonly string[];
  projectBudgetAmount: string | null;
  revisedTotal: string;
  currency: 'VND' | 'USD' | 'EUR';
}): ProjectBoqAdvisorStarterRow[] {
  const { locale, existingLineCodes, projectBudgetAmount, revisedTotal, currency } = args;
  const usedCodes = new Set(existingLineCodes.map((c) => c.trim().toLowerCase()));
  const remainingBudgetDec =
    projectBudgetAmount !== null && money(projectBudgetAmount).greaterThan(ZERO)
      ? Decimal.max(ZERO, money(projectBudgetAmount).minus(money(revisedTotal)))
      : null;

  const scopeText = [
    args.projectName,
    args.projectDescription ?? '',
    ...args.milestoneNames,
    ...args.taskTitles,
  ].join(' ');
  const template = detectDomainTemplate(scopeText).slice(0, PROJECT_BOQ_ADVISOR_STARTER_ROWS_MAX);
  const amounts = splitBudgetByWeights(
    remainingBudgetDec,
    template.map((t) => t.weightPct),
    currency,
  );

  let codeSeq = 1;
  return template.map((item, idx) => {
    const picked = nextFreeBoqCode(usedCodes, codeSeq);
    codeSeq = picked.nextNum;
    return {
      code: picked.code,
      name: locale === 'en' ? item.nameEn : item.nameVi,
      category: item.category,
      unit: locale === 'en' ? item.unitEn : item.unitVi,
      plannedAmount: amounts[idx] ?? '0.0000',
      alertThresholdPct: PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
      rationale: locale === 'en' ? item.rationaleEn : item.rationaleVi,
    };
  });
}

const VI_CATEGORY_LABELS: Record<ProjectBudgetLineCategoryContract, string> = {
  materials: 'vật tư',
  subcontractor: 'thầu phụ',
  labor: 'nhân công',
  equipment: 'thiết bị',
  travel: 'đi lại / vận chuyển',
  software: 'phần mềm',
  overhead: 'quản lý chung',
  other: 'chi phí khác',
};

function buildDeterministicRetagSuggestions(args: {
  locale: 'vi' | 'en';
  budgetLines: readonly ProjectBoqAdvisorLineSnapshot[];
  untaggedItems: readonly ProjectBoqAdvisorUntaggedItem[];
}): ProjectBoqAdvisorRetagSuggestion[] {
  const { locale, budgetLines, untaggedItems } = args;
  if (budgetLines.length === 0 || untaggedItems.length === 0) return [];

  const lineIndex = budgetLines.map((line) => ({
    line,
    tokens: new Set(extractTokens(`${line.code} ${line.name}`)),
  }));

  const suggestions: ProjectBoqAdvisorRetagSuggestion[] = [];

  for (const item of untaggedItems) {
    const itemTokens = extractTokens(item.itemLabel);
    let preferredCat: ProjectBudgetLineCategoryContract | null = null;
    if (item.itemKind === 'material_issue') {
      preferredCat = 'materials';
    } else if (item.itemKind === 'work_order') {
      preferredCat = 'subcontractor';
    } else if (item.itemKind === 'expense') {
      preferredCat =
        mapExpenseCategoryHint(item.categoryHint) ??
        inferCategoryFromText(item.itemLabel) ??
        (item.categoryHint?.trim().toLowerCase() === 'other' ? 'other' : null);
    } else {
      preferredCat = inferCategoryFromText(item.itemLabel);
    }

    let best: {
      line: ProjectBoqAdvisorLineSnapshot;
      score: number;
      tokenMatches: number;
      categoryMatched: boolean;
    } | null = null;

    const categoryMatchesCount = preferredCat
      ? lineIndex.filter((entry) => entry.line.category === preferredCat).length
      : 0;

    for (const entry of lineIndex) {
      let score = 0;
      let tokenMatches = 0;
      const categoryMatched = preferredCat !== null && entry.line.category === preferredCat;
      if (categoryMatched) {
        score += 4;
      } else if (item.itemKind === 'material_issue' && entry.line.category === 'equipment') {
        score += 1;
      } else if (item.itemKind === 'work_order' && entry.line.category === 'labor') {
        score += 1;
      }

      for (const tok of itemTokens) {
        if (entry.tokens.has(tok)) {
          tokenMatches += 1;
          score += 3;
        }
      }

      if (score <= 0) continue;
      if (!best || score > best.score) {
        best = { line: entry.line, score, tokenMatches, categoryMatched };
      }
    }

    if (!best) continue;

    const confidence: 'high' | 'medium' | 'low' =
      (best.categoryMatched && best.tokenMatches >= 1) ||
      (best.categoryMatched &&
        categoryMatchesCount === 1 &&
        (item.itemKind === 'material_issue' || item.itemKind === 'work_order'))
        ? 'high'
        : best.tokenMatches >= 1 || (best.categoryMatched && categoryMatchesCount === 1)
          ? 'medium'
          : 'low';

    const viCatLabel = VI_CATEGORY_LABELS[best.line.category];
    const reason =
      locale === 'en'
        ? best.categoryMatched && best.tokenMatches >= 1
          ? `Matches category ${best.line.category} and shared keywords with ${best.line.code}.`
          : best.categoryMatched
            ? `Matches BOQ category ${best.line.category} under ${best.line.code}.`
            : best.tokenMatches >= 1
              ? `Matches descriptive keywords on BOQ line ${best.line.code}.`
              : `Matches related BOQ category ${best.line.category} under ${best.line.code}.`
        : best.categoryMatched && best.tokenMatches >= 1
          ? `Khớp nhóm ${viCatLabel} và từ khóa mô tả của hạng mục ${best.line.code}.`
          : best.categoryMatched
            ? `Khớp nhóm ${viCatLabel} của hạng mục ${best.line.code}.`
            : best.tokenMatches >= 1
              ? `Khớp từ khóa mô tả với hạng mục dự toán ${best.line.code}.`
              : `Khớp nhóm liên quan ${viCatLabel} của hạng mục ${best.line.code}.`;

    suggestions.push({
      itemKind: item.itemKind,
      itemId: item.itemId,
      itemLabel: item.itemLabel,
      itemAmount: item.amount,
      suggestedBudgetLineId: best.line.id,
      suggestedBudgetLineCode: best.line.code,
      suggestedBudgetLineName: best.line.name,
      confidence,
      reason,
    });
  }

  return suggestions;
}

function buildDeterministicVarianceFlags(args: {
  lines: readonly ProjectBudgetLineVarianceItem[];
  unallocTagableExposureDec: InstanceType<typeof Decimal>;
  untaggedItemCount: number;
  budgetAllocationDelta: string | null;
}): ProjectBoqAdvisorVarianceFlag[] {
  const flags: ProjectBoqAdvisorVarianceFlag[] = [];
  const activeOrLocked = args.lines.filter((l) => l.status !== 'archived');

  if (activeOrLocked.length === 0) {
    flags.push({
      code: 'NO_BUDGET_LINES',
      severity: 'info',
      count: 0,
      amount: null,
      budgetLineIds: [],
    });
  }

  const overLines = activeOrLocked.filter((l) => l.varianceStatus === 'over_budget');
  if (overLines.length > 0) {
    let overAmountDec = ZERO;
    for (const l of overLines) {
      const over = money(l.totalExposureAmount).minus(money(l.revisedAmount));
      if (over.greaterThan(ZERO)) overAmountDec = overAmountDec.plus(over);
    }
    flags.push({
      code: 'LINE_OVER_BUDGET',
      severity: 'critical',
      count: overLines.length,
      amount: formatMoney4(overAmountDec),
      budgetLineIds: overLines.slice(0, 10).map((l) => l.id),
    });
  }

  const warnLines = activeOrLocked.filter((l) => l.varianceStatus === 'warning');
  if (warnLines.length > 0) {
    let warnExposureDec = ZERO;
    for (const l of warnLines) {
      warnExposureDec = warnExposureDec.plus(money(l.totalExposureAmount));
    }
    flags.push({
      code: 'LINE_NEAR_THRESHOLD',
      severity: 'warn',
      count: warnLines.length,
      amount: formatMoney4(warnExposureDec),
      budgetLineIds: warnLines.slice(0, 10).map((l) => l.id),
    });
  }

  const committedSpikeLines = activeOrLocked.filter((l) => {
    const committed = money(l.committedAmount);
    if (committed.lessThanOrEqualTo(ZERO)) return false;
    if (l.varianceStatus !== 'over_budget' && l.varianceStatus !== 'warning') return false;
    const revised = money(l.revisedAmount);
    const actual = money(l.actualAmount);
    if (revised.lessThanOrEqualTo(ZERO)) return actual.lessThanOrEqualTo(ZERO);
    return actual.mul(HUNDRED).lessThan(revised.mul(l.alertThresholdPct));
  });
  if (committedSpikeLines.length > 0) {
    let committedSum = ZERO;
    for (const l of committedSpikeLines) {
      committedSum = committedSum.plus(money(l.committedAmount));
    }
    flags.push({
      code: 'COMMITTED_EXPOSURE_SPIKE',
      severity: 'warn',
      count: committedSpikeLines.length,
      amount: formatMoney4(committedSum),
      budgetLineIds: committedSpikeLines.slice(0, 10).map((l) => l.id),
    });
  }

  if (args.unallocTagableExposureDec.greaterThan(ZERO) || args.untaggedItemCount > 0) {
    flags.push({
      code: 'UNALLOCATED_COST_POOL',
      severity: 'warn',
      count: args.untaggedItemCount,
      amount: formatMoney4(args.unallocTagableExposureDec),
      budgetLineIds: [],
    });
  }

  if (activeOrLocked.length > 0 && args.budgetAllocationDelta !== null) {
    const deltaDec = money(args.budgetAllocationDelta);
    if (!deltaDec.isZero()) {
      flags.push({
        code: 'BUDGET_ALLOCATION_MISMATCH',
        severity: deltaDec.isNegative() ? 'warn' : 'info',
        count: activeOrLocked.length,
        amount: formatMoney4(deltaDec),
        budgetLineIds: [],
      });
    }
  }

  return flags;
}

function buildDeterministicRecommendedActions(args: {
  locale: 'vi' | 'en';
  mode: ProjectBoqAdvisorMode;
  flags: readonly ProjectBoqAdvisorVarianceFlag[];
  starterRowCount: number;
  retagCount: number;
}): ProjectBoqAdvisorRecommendedAction[] {
  const { locale, mode, flags, starterRowCount, retagCount } = args;
  const actions: ProjectBoqAdvisorRecommendedAction[] = [];
  const findFlag = (code: ProjectBoqAdvisorFlagCode) => flags.find((f) => f.code === code);

  const noLines = findFlag('NO_BUDGET_LINES');
  if (mode === 'starter' || noLines) {
    actions.push({
      kind: 'create_starter_boq',
      priority: 'high',
      flagCode: noLines ? 'NO_BUDGET_LINES' : null,
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? mode === 'starter'
            ? 'Review and apply proposed starter BOQ lines'
            : 'Run BOQ starter to set up project budget lines'
          : mode === 'starter'
            ? 'Rà soát và áp dụng danh sách hạng mục dự toán BOQ khởi tạo'
            : 'Chạy chế độ khởi tạo BOQ để thiết lập hạng mục dự toán',
      rationale:
        locale === 'en'
          ? mode === 'starter'
            ? `Prepared ${starterRowCount} starter BOQ rows for manual confirmation before saving.`
            : 'No BOQ lines exist yet; run the BOQ starter mode to generate proposed lines for review.'
          : mode === 'starter'
            ? `Đã chuẩn bị ${starterRowCount} hạng mục dự toán khởi tạo để quản lý kiểm tra trước khi lưu.`
            : 'Dự án chưa có hạng mục BOQ; hãy chạy chế độ gợi ý BOQ khởi tạo để lập danh sách dự toán.',
    });
  }

  const overFlag = findFlag('LINE_OVER_BUDGET');
  if (overFlag) {
    actions.push({
      kind: 'review_overrun_lines',
      priority: 'high',
      flagCode: 'LINE_OVER_BUDGET',
      citedBudgetLineIds: overFlag.budgetLineIds.slice(0, 5),
      label:
        locale === 'en'
          ? 'Review over-budget BOQ lines before approving new costs'
          : 'Rà soát các hạng mục BOQ vượt dự toán trước khi duyệt chi mới',
      rationale:
        locale === 'en'
          ? `${overFlag.count} BOQ lines currently exceed revised budget when including open commitments.`
          : `Có ${overFlag.count} hạng mục BOQ đã vượt dự toán điều chỉnh khi cộng cả chi phí cam kết đang mở.`,
    });
  }

  const unallocFlag = findFlag('UNALLOCATED_COST_POOL');
  if (unallocFlag && mode === 'starter') {
    actions.push({
      kind: 'retag_unallocated_costs',
      priority: 'medium',
      flagCode: 'UNALLOCATED_COST_POOL',
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? 'Run variance & re-tag mode after saving BOQ'
          : 'Chạy chế độ phân tích chênh lệch và gắn mã sau khi lưu BOQ',
      rationale:
        locale === 'en'
          ? `${unallocFlag.count} unallocated cost items exist; switch to variance & re-tag mode to review batch assignment suggestions.`
          : `Hiện có ${unallocFlag.count} khoản chi phí chưa gắn mã; chuyển sang chế độ phân tích chênh lệch để xem gợi ý gán hàng loạt.`,
    });
  } else if (unallocFlag && retagCount > 0) {
    actions.push({
      kind: 'retag_unallocated_costs',
      priority: 'high',
      flagCode: 'UNALLOCATED_COST_POOL',
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? 'Confirm batch re-tagging for unallocated project costs'
          : 'Xác nhận phân bổ hàng loạt chi phí chưa gắn hạng mục BOQ',
      rationale:
        locale === 'en'
          ? `${retagCount} untagged cost items matched active BOQ lines and are ready for manager approval.`
          : `Có ${retagCount} khoản chi phí chưa gắn mã khớp với hạng mục BOQ đang hoạt động để quản lý duyệt gán.`,
    });
  } else if (unallocFlag) {
    actions.push({
      kind: 'retag_unallocated_costs',
      priority: 'medium',
      flagCode: 'UNALLOCATED_COST_POOL',
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? 'Review unallocated project costs manually'
          : 'Rà soát thủ công các khoản chi phí chưa gắn hạng mục BOQ',
      rationale:
        locale === 'en'
          ? `${unallocFlag.count} unallocated cost items had no automatic BOQ match; assign them manually or add a matching BOQ line.`
          : `Có ${unallocFlag.count} khoản chi phí chưa gắn mã chưa khớp tự động với hạng mục BOQ hiện có; hãy gán thủ công hoặc bổ sung hạng mục phù hợp.`,
    });
  }

  const warnFlag = findFlag('LINE_NEAR_THRESHOLD');
  if (warnFlag) {
    actions.push({
      kind: 'review_warning_lines',
      priority: 'medium',
      flagCode: 'LINE_NEAR_THRESHOLD',
      citedBudgetLineIds: warnFlag.budgetLineIds.slice(0, 5),
      label:
        locale === 'en'
          ? 'Check BOQ lines approaching their alert threshold'
          : 'Kiểm tra các hạng mục BOQ gần chạm trần cảnh báo',
      rationale:
        locale === 'en'
          ? `${warnFlag.count} BOQ lines crossed their configured alert percentage.`
          : `Có ${warnFlag.count} hạng mục BOQ đã chạm ngưỡng tỷ lệ cảnh báo đã cài đặt.`,
    });
  }

  const spikeFlag = findFlag('COMMITTED_EXPOSURE_SPIKE');
  if (spikeFlag) {
    actions.push({
      kind: 'review_committed_exposure',
      priority: 'medium',
      flagCode: 'COMMITTED_EXPOSURE_SPIKE',
      citedBudgetLineIds: spikeFlag.budgetLineIds.slice(0, 5),
      label:
        locale === 'en'
          ? 'Verify open work orders and advances pushing BOQ exposure'
          : 'Đối chiếu lệnh giao việc và tạm ứng đang đẩy mức chịu chi BOQ',
      rationale:
        locale === 'en'
          ? `Open commitments on ${spikeFlag.count} BOQ lines drive exposure into warning or overrun status.`
          : `Cam kết đang mở tại ${spikeFlag.count} hạng mục đang đẩy mức chịu chi vào vùng cảnh báo hoặc vượt trần.`,
    });
  }

  const mismatchFlag = findFlag('BUDGET_ALLOCATION_MISMATCH');
  if (mismatchFlag) {
    actions.push({
      kind: 'reconcile_project_budget',
      priority: 'low',
      flagCode: 'BUDGET_ALLOCATION_MISMATCH',
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? 'Reconcile total revised BOQ against project budget ceiling'
          : 'Đối chiếu tổng dự toán BOQ điều chỉnh với trần ngân sách dự án',
      rationale:
        locale === 'en'
          ? 'The sum of active BOQ lines differs from the configured top-level project budget.'
          : 'Tổng dự toán các hạng mục BOQ đang chênh lệch so với tổng ngân sách cấu hình của dự án.',
    });
  }

  if (actions.length === 0) {
    actions.push({
      kind: 'keep_monitoring',
      priority: 'low',
      flagCode: null,
      citedBudgetLineIds: [],
      label:
        locale === 'en'
          ? 'Continue tracking BOQ line variance'
          : 'Tiếp tục theo dõi chênh lệch dự toán BOQ',
      rationale:
        locale === 'en'
          ? 'All active BOQ lines are within budget thresholds with no unallocated cost pool.'
          : 'Các hạng mục dự toán đang nằm trong ngưỡng kiểm soát và không có khoản chi chưa phân bổ.',
    });
  }

  return actions.slice(0, 6);
}

export const projectBudgetLineAdvisorInputs = defineQuery({
  name: 'projects.budget_line.advisor_inputs',
  input: zProjectBoqAdvisorInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBoqAdvisorInputsSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const [varianceSummary, vyAccess, aiMeta, milestonesRows, tasksRows, untaggedRes] =
      await Promise.all([
        loadProjectBudgetLineVarianceSummary(ctx.trx, ctx.orgId, project, false),
        checkProjectsVyAccess(ctx, { requireNotes: false }),
        loadProjectsAiMeta(ctx.trx, ctx.orgId),
        ctx.trx
          .selectFrom('ludy_projects.project_milestone')
          .select(['name'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .orderBy('sort_key', 'asc')
          .orderBy('id', 'asc')
          .limit(MILESTONE_SCAN_MAX)
          .execute(),
        ctx.trx
          .selectFrom('ludy_projects.project_task as pt')
          .innerJoin('ludy_kernel.task as t', (join) =>
            join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
          )
          .select(['t.title as title'])
          .where('pt.org_id', '=', ctx.orgId)
          .where('pt.project_id', '=', project.id)
          .orderBy('pt.created_at', 'desc')
          .orderBy('pt.id', 'desc')
          .limit(TASK_SCAN_MAX)
          .execute(),
        sql<RawUntaggedRow>`
          SELECT *
          FROM (
            SELECT
              'expense'::text AS item_kind,
              pe.id AS item_id,
              pe.title AS raw_label,
              pe.category::text AS category_hint,
              pe.amount::text AS amount_raw,
              NULL::text AS settled_expense_amount,
              NULL::text AS returned_cash_amount,
              NULL::text AS overspend_reimbursed_amount,
              NULL::text AS item_status,
              pe.incurred_on AS item_date
            FROM ludy_projects.project_expense pe
            WHERE pe.org_id = ${ctx.orgId}::uuid
              AND pe.project_id = ${project.id}::uuid
              AND pe.currency = ${project.budget_currency}
              AND (
                pe.budget_line_id IS NULL
                OR NOT EXISTS (
                  SELECT 1 FROM ludy_projects.project_budget_line bl
                  WHERE bl.org_id = pe.org_id
                    AND bl.project_id = pe.project_id
                    AND bl.id = pe.budget_line_id
                    AND bl.status <> 'archived'
                )
              )
            UNION ALL
            SELECT
              'material_issue'::text AS item_kind,
              pmi.id AS item_id,
              pmi.item_name AS raw_label,
              'materials'::text AS category_hint,
              pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)::text AS amount_raw,
              NULL::text AS settled_expense_amount,
              NULL::text AS returned_cash_amount,
              NULL::text AS overspend_reimbursed_amount,
              pmi.status::text AS item_status,
              pmi.issued_on AS item_date
            FROM ludy_projects.project_material_issue pmi
            WHERE pmi.org_id = ${ctx.orgId}::uuid
              AND pmi.project_id = ${project.id}::uuid
              AND pmi.currency = ${project.budget_currency}
              AND pmi.status <> 'voided'
              AND (
                pmi.budget_line_id IS NULL
                OR NOT EXISTS (
                  SELECT 1 FROM ludy_projects.project_budget_line bl
                  WHERE bl.org_id = pmi.org_id
                    AND bl.project_id = pmi.project_id
                    AND bl.id = pmi.budget_line_id
                    AND bl.status <> 'archived'
                )
              )
            UNION ALL
            SELECT
              'work_order'::text AS item_kind,
              pwo.id AS item_id,
              pwo.title AS raw_label,
              'subcontractor'::text AS category_hint,
              pwo.agreed_amount::text AS amount_raw,
              NULL::text AS settled_expense_amount,
              NULL::text AS returned_cash_amount,
              NULL::text AS overspend_reimbursed_amount,
              pwo.status::text AS item_status,
              COALESCE(pwo.due_on, (pwo.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS item_date
            FROM ludy_projects.project_work_order pwo
            WHERE pwo.org_id = ${ctx.orgId}::uuid
              AND pwo.project_id = ${project.id}::uuid
              AND pwo.currency = ${project.budget_currency}
              AND pwo.status IN ('draft', 'sent', 'submitted', 'revision_requested')
              AND (
                pwo.budget_line_id IS NULL
                OR NOT EXISTS (
                  SELECT 1 FROM ludy_projects.project_budget_line bl
                  WHERE bl.org_id = pwo.org_id
                    AND bl.project_id = pwo.project_id
                    AND bl.id = pwo.budget_line_id
                    AND bl.status <> 'archived'
                )
              )
            UNION ALL
            SELECT
              'cash_advance'::text AS item_kind,
              pca.id AS item_id,
              pca.purpose AS raw_label,
              NULL::text AS category_hint,
              pca.amount::text AS amount_raw,
              pca.settled_expense_amount::text AS settled_expense_amount,
              pca.returned_cash_amount::text AS returned_cash_amount,
              pca.overspend_reimbursed_amount::text AS overspend_reimbursed_amount,
              pca.status::text AS item_status,
              pca.advance_date AS item_date
            FROM ludy_projects.project_cash_advance pca
            WHERE pca.org_id = ${ctx.orgId}::uuid
              AND pca.project_id = ${project.id}::uuid
              AND pca.currency = ${project.budget_currency}
              AND pca.status IN ('open', 'partially_settled')
              AND (
                pca.budget_line_id IS NULL
                OR NOT EXISTS (
                  SELECT 1 FROM ludy_projects.project_budget_line bl
                  WHERE bl.org_id = pca.org_id
                    AND bl.project_id = pca.project_id
                    AND bl.id = pca.budget_line_id
                    AND bl.status <> 'archived'
                )
              )
          ) u
          ORDER BY u.item_date DESC, u.item_id DESC
          LIMIT ${PROJECT_BOQ_ADVISOR_UNTAGGED_SCAN_MAX + 1}`.execute(ctx.trx),
      ]);

    const asOfDate = aiMeta.todayVn || toDateString(new Date());
    const truncated = untaggedRes.rows.length > PROJECT_BOQ_ADVISOR_UNTAGGED_SCAN_MAX;
    const boundedUntaggedRows = untaggedRes.rows.slice(0, PROJECT_BOQ_ADVISOR_UNTAGGED_SCAN_MAX);

    const safeProjectName = stripBoqAdvisorPii(project.name, 120) || 'Project';
    const safeProjectDescription = project.description
      ? stripBoqAdvisorPii(project.description, 320) || null
      : null;

    const milestoneNames = milestonesRows
      .map((m) => stripBoqAdvisorPii(m.name, 120))
      .filter((s) => s.length > 0);
    const taskTitles = tasksRows
      .map((t) => stripBoqAdvisorPii(t.title, 120))
      .filter((s) => s.length > 0);

    const budgetLines: ProjectBoqAdvisorLineSnapshot[] = varianceSummary.lines
      .filter((l): l is ProjectBudgetLineVarianceItem & { status: 'active' | 'locked' } =>
        l.status === 'active' || l.status === 'locked',
      )
      .map((l) => ({
        id: l.id,
        code: stripBoqAdvisorPii(l.code, 32) || l.code,
        name: stripBoqAdvisorPii(l.name, 140) || l.code,
        category: l.category,
        status: l.status,
        plannedAmount: l.plannedAmount,
        revisedAmount: l.revisedAmount,
        actualAmount: l.actualAmount,
        committedAmount: l.committedAmount,
        totalExposureAmount: l.totalExposureAmount,
        remainingAmount: l.remainingAmount,
        exposureUtilizationPct: l.exposureUtilizationPct,
        alertThresholdPct: l.alertThresholdPct,
        varianceStatus: l.varianceStatus,
      }));

    const existingLineCodes = budgetLines.map((l) => l.code);

    const untaggedItems: ProjectBoqAdvisorUntaggedItem[] = boundedUntaggedRows.map((row) => {
      const kind = row.item_kind as ProjectBudgetLineAssignKind;
      let amountDec: InstanceType<typeof Decimal>;
      if (kind === 'cash_advance') {
        amountDec = computeAdvanceOpenRemaining({
          amount: row.amount_raw,
          settled_expense_amount: row.settled_expense_amount ?? '0',
          returned_cash_amount: row.returned_cash_amount ?? '0',
          overspend_reimbursed_amount: row.overspend_reimbursed_amount ?? '0',
          status: row.item_status ?? 'open',
        });
      } else {
        amountDec = Decimal.max(ZERO, money(row.amount_raw));
      }
      const fallbackLabel =
        kind === 'material_issue'
          ? locale === 'en'
            ? 'Material issue'
            : 'Xuất vật tư'
          : kind === 'work_order'
            ? locale === 'en'
              ? 'Subcontractor work order'
              : 'Lệnh giao việc thầu phụ'
            : kind === 'cash_advance'
              ? locale === 'en'
                ? 'Cash advance'
                : 'Tạm ứng dự án'
              : locale === 'en'
                ? 'Project expense'
                : 'Chi phí dự án';
      return {
        itemKind: kind,
        itemId: row.item_id,
        itemLabel: stripBoqAdvisorPii(row.raw_label, 140) || fallbackLabel,
        categoryHint: row.category_hint,
        amount: formatMoney4(amountDec),
        date: toDateString(row.item_date),
      };
    });

    const unalloc = varianceSummary.unallocated;
    const unallocTagableExposureDec = money(unalloc.actualExpenseAmount)
      .plus(money(unalloc.actualMaterialAmount))
      .plus(money(unalloc.committedWorkOrderAmount))
      .plus(money(unalloc.committedAdvanceAmount));
    const exactUntaggedCount =
      unalloc.expenseCount +
      unalloc.materialIssueCount +
      unalloc.openWorkOrderCount +
      unalloc.openAdvanceCount;

    const metrics: ProjectBoqAdvisorMetrics = {
      currency: varianceSummary.projectCurrency,
      projectBudgetAmount: varianceSummary.totals.projectBudgetAmount,
      plannedTotal: varianceSummary.totals.plannedTotal,
      revisedTotal: varianceSummary.totals.revisedTotal,
      actualTotal: varianceSummary.totals.actualTotal,
      committedTotal: varianceSummary.totals.committedTotal,
      totalExposureTotal: varianceSummary.totals.totalExposureTotal,
      remainingTotal: varianceSummary.totals.remainingTotal,
      unallocatedExposureTotal: formatMoney4(unallocTagableExposureDec),
      budgetAllocationDelta: varianceSummary.totals.budgetAllocationDelta,
      activeLineCount: varianceSummary.totals.activeLineCount,
      lockedLineCount: varianceSummary.totals.lockedLineCount,
      overBudgetLineCount: varianceSummary.totals.overBudgetLineCount,
      warningLineCount: varianceSummary.totals.warningLineCount,
      untaggedItemCount: exactUntaggedCount,
    };

    const flags = buildDeterministicVarianceFlags({
      lines: varianceSummary.lines,
      unallocTagableExposureDec,
      untaggedItemCount: exactUntaggedCount,
      budgetAllocationDelta: varianceSummary.totals.budgetAllocationDelta,
    });

    const deterministicStarterRows = buildDeterministicStarterRows({
      locale,
      projectName: safeProjectName,
      projectDescription: safeProjectDescription,
      milestoneNames,
      taskTitles,
      existingLineCodes,
      projectBudgetAmount: metrics.projectBudgetAmount,
      revisedTotal: metrics.revisedTotal,
      currency: metrics.currency,
    });

    const deterministicRetagSuggestions = buildDeterministicRetagSuggestions({
      locale,
      budgetLines,
      untaggedItems,
    });

    const deterministicRecommendedActions = buildDeterministicRecommendedActions({
      locale,
      mode: input.mode,
      flags,
      starterRowCount: deterministicStarterRows.length,
      retagCount: deterministicRetagSuggestions.length,
    });

    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    return {
      projectId: project.id,
      projectName: safeProjectName,
      projectDescription: safeProjectDescription,
      mode: input.mode,
      asOfDate,
      locale,
      truncated,
      milestoneNames,
      taskTitles,
      existingLineCodes,
      metrics,
      flags,
      budgetLines,
      untaggedItems,
      deterministicStarterRows,
      deterministicRetagSuggestions,
      deterministicRecommendedActions,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectBudgetLineAdvisorQueries: QueryDef<unknown, unknown>[] = [
  projectBudgetLineAdvisorInputs,
] as unknown as QueryDef<unknown, unknown>[];
