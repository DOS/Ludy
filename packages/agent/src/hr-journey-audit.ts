// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): Ly's zero-PII Onboarding Day 1-90 & Exit Checklist audit coworker (`hr.journey_audit`).
// Strictly self-contained (zero @ludy/kernel-contract dependency).
// Reads anonymized counts, milestone/category coverage enums, and closed-catalog template entries ONLY:
// ZERO employee names, emails, phones, IDs, titles, descriptions, or salaries ever enter the prompt.
// Every proposal comes exclusively from the caller-supplied closed catalog (works 100% with AI off).
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasNegativeNumberSign,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';
import { safeNormalize } from './mark-run-cap.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks, hasRecruitingAddress } from './recruiting-coworker.ts';

export const HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS = 500;
export const HR_JOURNEY_AUDIT_AI_NOTE_MAX_CHARS = 300;
export const HR_JOURNEY_AUDIT_MAX_PROPOSALS = 5;

export type HrJourneyKindFact = 'onboarding' | 'exit';
export type HrJourneyMilestoneFact = 'day_1' | 'day_30' | 'day_60' | 'day_90' | 'exit';
export type HrJourneyCategoryFact =
  | 'paperwork'
  | 'access_it'
  | 'equipment'
  | 'orientation'
  | 'training'
  | 'compliance'
  | 'feedback'
  | 'goals'
  | 'knowledge_transfer'
  | 'final_pay'
  | 'offboarding_admin';
export type HrJourneyOwnerRoleFact = 'hr' | 'manager' | 'it' | 'employee' | 'finance';

export interface HrJourneyCatalogEntryFact {
  templateKey: string;
  journeyKind: HrJourneyKindFact;
  milestone: HrJourneyMilestoneFact;
  category: HrJourneyCategoryFact;
  ownerRole: HrJourneyOwnerRoleFact;
  isSensitive: boolean;
  offsetDays: number;
  titleVi: string;
  titleEn: string;
  descriptionVi: string;
  descriptionEn: string;
}

export interface HrJourneyProposalFact {
  templateKey: string;
  journeyKind: HrJourneyKindFact;
  milestone: HrJourneyMilestoneFact;
  category: HrJourneyCategoryFact;
  ownerRole: HrJourneyOwnerRoleFact;
  isSensitive: boolean;
  title: string;
  description: string;
  suggestedOffsetDays: number;
  reason: string;
}

export type HrJourneyAuditAiReason =
  | 'ok'
  | 'off'
  | 'budget'
  | 'rate_limited'
  | 'unavailable'
  | 'refused';

export interface HrJourneyAuditFactInput {
  language: 'vi' | 'en';
  todayIso: string;
  journeyKind: HrJourneyKindFact;
  totalItems: number;
  completedItems: number;
  overdueItems: number;
  existingTemplateKeys: readonly string[];
  presentMilestones: readonly HrJourneyMilestoneFact[];
  presentCategories: readonly HrJourneyCategoryFact[];
  overdueByMilestone: Readonly<Record<string, number>>;
  catalog: readonly HrJourneyCatalogEntryFact[];
}

export interface HrJourneyAuditDeterministicBrief {
  summary: string;
  overdueCount: number;
  missingMilestones: HrJourneyMilestoneFact[];
  missingCategories: HrJourneyCategoryFact[];
  proposals: HrJourneyProposalFact[];
  usedAi: false;
}

export interface HrJourneyAuditOutcome {
  summary: string | null;
  deterministic: HrJourneyAuditDeterministicBrief;
  proposals: HrJourneyProposalFact[];
  usedAi: boolean;
  ai: {
    ok: boolean;
    reason: HrJourneyAuditAiReason;
  };
}

export const zHrJourneyAuditAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 short qualitative focus sentence highlighting priority missing areas or readiness advice (max ${HR_JOURNEY_AUDIT_AI_NOTE_MAX_CHARS} chars). Zero numbers, zero digits, zero dates, zero milestone days, zero names, zero emails, zero phones, zero IDs, zero money amounts, zero em dashes. The server prepends all exact counts deterministically.`,
    ),
  proposedTemplateKeys: z
    .array(z.string().max(80))
    .max(HR_JOURNEY_AUDIT_MAX_PROPOSALS)
    .describe('Up to 5 template keys chosen strictly from the provided missingTemplateKeys list.'),
});
export type HrJourneyAuditAiOutput = z.infer<typeof zHrJourneyAuditAiOut>;

export type HrJourneyAuditGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrJourneyAuditAiOutput | null; usage?: AiUsage | undefined }>;

export interface RunHrJourneyAuditOptions {
  aiEnabled?: boolean | undefined;
  generate?: HrJourneyAuditGenerator | null | undefined;
  forbidden?: readonly string[] | undefined;
  onUsage?: ((usage: AiUsage) => void) | undefined;
}

const MILESTONE_ORDER_BY_KIND: Record<HrJourneyKindFact, readonly HrJourneyMilestoneFact[]> = {
  onboarding: ['day_1', 'day_30', 'day_60', 'day_90'],
  exit: ['exit'],
};

const REQUIRED_CATEGORIES_BY_KIND: Record<HrJourneyKindFact, readonly HrJourneyCategoryFact[]> = {
  onboarding: [
    'paperwork',
    'access_it',
    'equipment',
    'orientation',
    'training',
    'compliance',
    'feedback',
    'goals',
  ],
  exit: [
    'knowledge_transfer',
    'equipment',
    'access_it',
    'final_pay',
    'offboarding_admin',
  ],
};

const CATEGORY_LABEL_VI: Record<HrJourneyCategoryFact, string> = {
  paperwork: 'Hồ sơ',
  access_it: 'Tài khoản & IT',
  equipment: 'Thiết bị',
  orientation: 'Hội nhập',
  training: 'Đào tạo',
  compliance: 'Tuân thủ',
  feedback: 'Phản hồi',
  goals: 'Mục tiêu',
  knowledge_transfer: 'Bàn giao công việc',
  final_pay: 'Lương cuối kỳ',
  offboarding_admin: 'Thủ tục nghỉ việc',
};

const MILESTONE_LABEL_VI: Record<HrJourneyMilestoneFact, string> = {
  day_1: 'Ngày 1',
  day_30: 'Ngày 30',
  day_60: 'Ngày 60',
  day_90: 'Ngày 90',
  exit: 'Nghỉ việc',
};

// Reject AI claims asserting it already added, approved, completed, or deleted checklist steps.
// Self-attributed or on-behalf completion claims are blocked while neutral phrases like "đã hoàn thành thay đổi" remain allowed.
const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?|automatically\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?(?:\s+and\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?)?|i\s+(?:have\s+)?(?:approved|added|completed|removed|deleted|created)\b|(?:has|have)\s+been\s+(?:added|approved|created|removed|deleted)\b|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|bổ\s{1,4}sung|tạo|hoàn\s{1,4}thành|hoàn\s{1,4}tất|xóa|đánh\s{1,4}dấu)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|bổ\s{1,4}sung|tạo|hoàn\s{1,4}thành|hoàn\s{1,4}tất|xóa)|đã\s{1,4}(?:được\s{1,4})?(?:duyệt|phê\s{1,4}duyệt|thêm|bổ\s{1,4}sung|tạo|xóa|đánh\s{1,4}dấu\s{1,4}hoàn\s{1,4}(?:thành|tất))|(?:tôi|mình|em|ly|ai|hệ\s{1,4}thống)\s{1,4}đã\s{1,4}hoàn\s{1,4}(?:thành|tất)|đã\s{1,4}hoàn\s{1,4}(?:thành|tất)\s{1,4}(?:giúp(?:\s{1,4}(?:bạn|anh|chị|em|hr|người\s{1,4}dùng))?|thay\s{1,4}(?:bạn|anh|chị|em|hr|người\s{1,4}dùng|cho)))(?![\p{L}\p{N}])/iu;
const FORBIDDEN_AUTO_MUTATE_FOLDED_RE =
  /(?<![\p{L}\p{N}])(?:tu\s{1,4}dong\s{1,4}(?:duyet|phe\s{1,4}duyet|them|bo\s{1,4}sung|tao|hoan\s{1,4}thanh|hoan\s{1,4}tat|xoa|danh\s{1,4}dau)|da\s{1,4}tu\s{1,4}dong\s{1,4}(?:duyet|phe\s{1,4}duyet|them|bo\s{1,4}sung|tao|hoan\s{1,4}thanh|hoan\s{1,4}tat|xoa)|da\s{1,4}(?:duoc\s{1,4})?(?:duyet|phe\s{1,4}duyet|them|bo\s{1,4}sung|tao|xoa|danh\s{1,4}dau\s{1,4}hoan\s{1,4}(?:thanh|tat))|(?:toi|minh|em|ly|ai|he\s{1,4}thong)\s{1,4}da\s{1,4}hoan\s{1,4}(?:thanh|tat)|da\s{1,4}hoan\s{1,4}(?:thanh|tat)\s{1,4}(?:giup(?:\s{1,4}(?:ban|anh|chi|em|hr|nguoi\s{1,4}dung))?|thay\s{1,4}(?:ban|anh|chi|em|hr|nguoi\s{1,4}dung|cho)))(?![\p{L}\p{N}])/iu;

// Reject zero/all status claims in the AI note that could contradict the server-computed deterministic counts.
const FORBIDDEN_STATUS_CLAIM_RE =
  /(?<![\p{L}\p{N}])(?:(?:chưa|không|chẳng)\s+(?:(?:có|còn)\s+)?(?:[\p{L}-]+\s+){0,5}(?:quá\s+hạn|trễ\s+hạn|thiếu)|(?:tất\s+cả|toàn\s+bộ|mọi)\s+(?:[\p{L}-]+\s+){0,4}(?:đã\s+|được\s+)?(?:hoàn\s+thành|hoàn\s+tất|xong|đủ)|đã\s+(?:hoàn\s+thành|hoàn\s+tất|làm\s+xong|xong)\s+(?:tất\s+cả|toàn\s+bộ|mọi|hết)|(?:checklist|hội\s+nhập)\s+(?:[\p{L}-]+\s+){0,2}đã\s+(?:đầy\s+đủ|hoàn\s+tất|hoàn\s+thành|xong)|no\s+(?:[\p{L}-]+\s+){0,4}(?:overdue|late|missing)|(?:all|every)\s+(?:[\p{L}-]+\s+){0,4}(?:(?:are|is|have\s+been|has\s+been)\s+)?(?:complete|completed|done|finished|present)|(?:completed|finished)\s+(?:all|every)|(?:onboarding|exit\s+)?checklist\s+(?:is|has\s+been)\s+(?:complete|completed|done|finished)|nothing\s+(?:is\s+)?(?:overdue|missing))(?![\p{L}\p{N}])/giu;
// On folded text, require a checklist noun right after "moi", drop bare "du", and exclude "gioi thieu" (introduce)
// so "nhân viên mới ... hoàn thành/đầy đủ/tham dự" and "giới thiệu với đội ngũ" stay allowed.
const FORBIDDEN_STATUS_CLAIM_FOLDED_RE =
  /(?<![\p{L}\p{N}])(?:(?:chua|khong|chang)\s+(?:(?:co|con)\s+)?(?:[\p{L}-]+\s+){0,5}(?:qua\s+han|tre\s+han|(?<!gioi\s)thieu)|(?:tat\s+ca|toan\s+bo)\s+(?:[\p{L}-]+\s+){0,4}(?:da\s+|duoc\s+)?(?:hoan\s+thanh|hoan\s+tat|xong)|da\s+(?:hoan\s+thanh|hoan\s+tat|lam\s+xong|xong)\s+(?:tat\s+ca|toan\s+bo|het|moi\s+(?:buoc|muc|viec|nhom|moc))|moi\s+(?:buoc|muc|viec|nhom|moc)\s+(?:[\p{L}-]+\s+){0,3}(?:da\s+|duoc\s+)?(?:hoan\s+thanh|hoan\s+tat|xong)|(?:checklist|hoi\s+nhap)\s+(?:[\p{L}-]+\s+){0,2}da\s+(?:day\s+du|hoan\s+tat|hoan\s+thanh|xong))(?![\p{L}\p{N}])/giu;
const ADVICE_LEAD_RE =
  /(?<![\p{L}\p{N}])(?:ensure|make\s+sure|đảm\s+bảo|dam\s+bao|cần|can)(?:\s+(?:that|rằng|rang))?\s+$/iu;

function hasForbiddenStatusClaim(text: string, re: RegExp): boolean {
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const lead = text.slice(Math.max(0, start - 32), start);
    if (ADVICE_LEAD_RE.test(lead)) continue;
    return true;
  }
  return false;
}

// AI commentary is strictly qualitative (zero numbers); the server always prepends deterministic counts.
const ANY_NUMBER_RE = /\p{N}/u;

// Reject unambiguous spelled-out counts before or after journey count nouns and day/milestone/duration labels.
// English and unaccented Vietnamese words run on unfolded NFKC text so "tên" never folds to English "ten"
// and "làm việc", "nhận việc", "nghỉ việc", "công việc", "thử việc", "mục tiêu", "từ mốc", "công ty", "tổ chức", "trình bày", "ngân hàng", "tỷ lệ", "một số", "tư vấn", "đầu tư", "vật tư", "năm nay/đầu/mới" stay allowed.
const VI_NUM_NFC =
  '(?:một(?!\\s+số(?![\\p{L}\\p{N}]))|mốt|hai|ba|bốn|(?<!đầu\\s)(?<!vật\\s)tư(?!\\s+vấn(?![\\p{L}\\p{N}]))|năm(?!\\s+(?:nay|đầu|mới)(?![\\p{L}\\p{N}]))|lăm|sáu|bảy|tám|chín|mười|mươi|vài|chục|trăm|nghìn|ngàn|triệu|(?:tỷ|tỉ)(?!\\s+lệ(?![\\p{L}\\p{N}])))';
const VI_NUM_ASCII = '(?:mot(?!\\s+so(?![\\p{L}\\p{N}]))|hai|ba|bon|chin|muoi|tram|nghin|trieu)';
const EN_NUM =
  '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)';
const COUNT_NOUNS_ALL =
  '(?:bước|mục(?!\\s+tiêu)|nhóm|mốc|(?<!làm\\s)(?<!nhận\\s)(?<!nghỉ\\s)(?<!công\\s)(?<!thử\\s)việc|đề\\s+xuất|quá\\s+hạn|trễ\\s+hạn|ngày|tuần|tháng|buoc|muc(?!\\s+tieu)|nhom|moc|(?<!lam\\s)(?<!nhan\\s)(?<!nghi\\s)(?<!cong\\s)(?<!thu\\s)viec|de\\s+xuat|qua\\s+han|tre\\s+han|ngay|tuan|thang|overdue|late|steps?|items?|tasks?|categor(?:y|ies)|milestones?|proposals?|days?|weeks?|months?)';
const LABEL_BEFORE_NUM =
  '(?:ngày|mốc|ngay|moc|day|milestone|bước|mục|nhóm|đề\\s+xuất|quá\\s+hạn|trễ\\s+hạn|buoc|muc|nhom|de\\s+xuat|qua\\s+han|tre\\s+han|steps?|items?|tasks?|categor(?:y|ies)|proposals?|overdue)';

const SPELLED_COUNT_NOUN_NFC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${VI_NUM_NFC}|${VI_NUM_ASCII}|${EN_NUM})(?:-[\\p{L}]+)?(?:(?:\\s+|-)[\\p{L}-]+){0,2}(?:\\s+|-)${COUNT_NOUNS_ALL}(?![\\p{L}\\p{N}])`,
  'iu',
);
const SPELLED_LABEL_BEFORE_NUM_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${LABEL_BEFORE_NUM}(?:\\s*[:=]\\s*|\\s+)(?:${VI_NUM_NFC}|${VI_NUM_ASCII}|${EN_NUM})(?![\\p{L}\\p{N}])`,
  'iu',
);

function foldVi(text: string): string {
  return safeNormalize(text, 'NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function sanitizeNoEmDash(text: string): string {
  // Preserve numeric ranges written with en-dash before replacing other en/em dashes with commas.
  return text.replace(/(?<=\d)\u2013(?=\d)/g, '-').replace(/[\u2014\u2013]/g, ', ');
}

function classifyProviderCatch(error: unknown): HrJourneyAuditAiReason | null {
  if (
    error instanceof AiBudgetExhaustedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'AI_BUDGET_EXHAUSTED')
  ) {
    return 'budget';
  }
  const info = classifyAiError(error);
  if (info.kind === 'rate_limit') return 'rate_limited';
  if (info.kind !== 'unknown' || NoObjectGeneratedError.isInstance(error)) return 'unavailable';
  return null;
}

function proposalReason(
  milestone: HrJourneyMilestoneFact,
  category: HrJourneyCategoryFact,
  language: 'vi' | 'en',
): string {
  if (language === 'en') {
    return `Missing ${category.replaceAll('_', ' ')} step in ${milestone.replaceAll('_', ' ')}.`;
  }
  return `Thiếu nhóm việc ${CATEGORY_LABEL_VI[category]} ở mốc ${MILESTONE_LABEL_VI[milestone]}.`;
}

function buildDeterministicSummary(
  input: HrJourneyAuditFactInput,
  missingCategoryCount: number,
  proposalCount: number,
): string {
  const journeyLabel =
    input.language === 'en'
      ? input.journeyKind === 'onboarding'
        ? 'onboarding'
        : 'exit'
      : input.journeyKind === 'onboarding'
        ? 'hội nhập'
        : 'nghỉ việc';

  const summary =
    input.language === 'en'
      ? input.totalItems === 0
        ? `No ${journeyLabel} checklist items yet. ${proposalCount} starter step(s) are suggested for human review.`
        : `Completed ${input.completedItems}/${input.totalItems} ${journeyLabel} steps, ${input.overdueItems} overdue, ${missingCategoryCount} missing category(ies), ${proposalCount} proposed addition(s) awaiting review.`
      : input.totalItems === 0
        ? `Chưa có mục checklist ${journeyLabel} nào. Đề xuất ${proposalCount} bước khởi đầu để HR duyệt trước khi thêm.`
        : `Đã hoàn thành ${input.completedItems}/${input.totalItems} bước ${journeyLabel}, ${input.overdueItems} bước quá hạn, thiếu ${missingCategoryCount} nhóm việc, có ${proposalCount} đề xuất bổ sung chờ duyệt.`;

  return sanitizeNoEmDash(summary);
}

export function buildDeterministicJourneyAudit(
  input: HrJourneyAuditFactInput,
): HrJourneyAuditDeterministicBrief {
  const milestoneOrder = MILESTONE_ORDER_BY_KIND[input.journeyKind];
  const presentMilestoneSet = new Set(input.presentMilestones);
  const missingMilestones = milestoneOrder.filter((m) => !presentMilestoneSet.has(m));

  const requiredCategories = REQUIRED_CATEGORIES_BY_KIND[input.journeyKind];
  const presentCategorySet = new Set(input.presentCategories);
  const missingCategories = requiredCategories.filter((c) => !presentCategorySet.has(c));

  const existingKeySet = new Set(input.existingTemplateKeys);
  const candidateTemplates = input.catalog.filter(
    (entry) =>
      entry.journeyKind === input.journeyKind &&
      !existingKeySet.has(entry.templateKey) &&
      (missingCategories.includes(entry.category) || missingMilestones.includes(entry.milestone)),
  );

  // If all categories/milestones are present, still offer up to 5 remaining starter keys not yet added.
  const orderedTemplates =
    candidateTemplates.length > 0
      ? candidateTemplates
      : input.catalog.filter(
          (entry) => entry.journeyKind === input.journeyKind && !existingKeySet.has(entry.templateKey),
        );

  const proposals: HrJourneyProposalFact[] = orderedTemplates
    .slice(0, HR_JOURNEY_AUDIT_MAX_PROPOSALS)
    .map((entry) => ({
      templateKey: entry.templateKey,
      journeyKind: entry.journeyKind,
      milestone: entry.milestone,
      category: entry.category,
      ownerRole: entry.ownerRole,
      isSensitive: entry.isSensitive,
      title: input.language === 'en' ? entry.titleEn : entry.titleVi,
      description: input.language === 'en' ? entry.descriptionEn : entry.descriptionVi,
      suggestedOffsetDays: entry.offsetDays,
      reason: proposalReason(entry.milestone, entry.category, input.language),
    }));

  const summary = buildDeterministicSummary(input, missingCategories.length, proposals.length);

  return {
    summary,
    overdueCount: input.overdueItems,
    missingMilestones,
    missingCategories,
    proposals,
    usedAi: false,
  };
}

function journeyAuditInstructions(language: 'vi' | 'en'): string {
  const langName = language === 'vi' ? 'Vietnamese' : 'English';
  return [
    `You are Ly, an operational HR coworker writing one short qualitative checklist focus sentence in ${langName}.`,
    'Input contains ONLY anonymized aggregate counts, milestone/category enums, and closed-catalog template keys.',
    'Do not include any numbers, digits, dates, milestone day numbers, employee names, emails, phones, IDs, or money amounts; the server prepends all exact counts deterministically.',
    'Do not claim any checklist item was added or completed automatically; a human must approve every addition.',
    'Do not use markdown, bullet points, or em dashes.',
    'Choose proposedTemplateKeys strictly from the provided missingTemplateKeys array.',
  ].join(' ');
}

function verifyQualitativeNote(
  raw: string | null | undefined,
  forbidden: readonly string[],
  maxChars: number,
): string | null {
  if (maxChars <= 0 || typeof raw !== 'string') return null;
  if (hasInvisibleFormat(raw)) return null;
  const rawTrimmed = raw.trim();
  if (!rawTrimmed || rawTrimmed.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  // Strip variation selectors before negative-sign and markup guards while preserving en-dash.
  const preCleaned = plainLine(rawTrimmed, HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS);
  if (!preCleaned || preCleaned.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  if (hasPromptMarkupLeak(rawTrimmed) || hasPromptMarkupLeak(preCleaned)) return null;
  // Check negative signs before sanitizeNoEmDash converts en-dash to ", ".
  if (hasNegativeNumberSign(preCleaned)) return null;
  const rawNormalized = sanitizeNoEmDash(preCleaned).trim();
  if (!rawNormalized || rawNormalized.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  const cleaned = plainLine(rawNormalized, HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS);
  if (!cleaned || cleaned.length > maxChars) return null;
  if (hasUngroundedMoneyOrIdToken(cleaned)) return null;
  if (hasUngroundedMoneyOrScaleWords(cleaned)) return null;
  if (hasMarkdownNoise(cleaned)) return null;
  if (hasObfuscatedContactOrLink(cleaned)) return null;
  if (hasRecruitingAddress(cleaned)) return null;
  if (hasAutonomousActionDirective(cleaned)) return null;
  // NFKC composes canonical Vietnamese diacritics and folds fullwidth/mathematical compatibility forms.
  const cleanedNfkc = safeNormalize(cleaned, 'NFKC');
  const cleanedFolded = foldVi(cleanedNfkc);
  if (FORBIDDEN_AUTO_MUTATE_RE.test(cleanedNfkc)) return null;
  if (FORBIDDEN_AUTO_MUTATE_FOLDED_RE.test(cleanedFolded)) return null;
  if (hasForbiddenStatusClaim(cleanedNfkc, FORBIDDEN_STATUS_CLAIM_RE)) return null;
  if (hasForbiddenStatusClaim(cleanedFolded, FORBIDDEN_STATUS_CLAIM_FOLDED_RE)) return null;
  if (ANY_NUMBER_RE.test(cleanedNfkc)) return null;
  if (SPELLED_COUNT_NOUN_NFC_RE.test(cleanedNfkc)) return null;
  if (SPELLED_LABEL_BEFORE_NUM_RE.test(cleanedNfkc)) return null;
  if (forbidden.length > 0 && findForbiddenLeaks(cleaned, forbidden).length > 0) return null;
  return cleaned;
}

export function createHrJourneyAuditGenerator(config: AiConfig): HrJourneyAuditGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.journey_audit', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrJourneyAuditAiOut }),
        system,
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...retries,
      }),
    );
    return {
      output: output ?? null,
      usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
    };
  };
}

export async function runHrJourneyAudit(
  input: HrJourneyAuditFactInput,
  options: RunHrJourneyAuditOptions = {},
): Promise<HrJourneyAuditOutcome> {
  const deterministic = buildDeterministicJourneyAudit(input);
  const forbidden = options.forbidden ?? [];

  if (options.aiEnabled === false || !options.generate) {
    return {
      summary: null,
      deterministic,
      proposals: deterministic.proposals,
      usedAi: false,
      ai: { ok: false, reason: 'off' },
    };
  }

  const catalogByKey = new Map<string, HrJourneyCatalogEntryFact>();
  for (const entry of input.catalog) {
    if (entry.journeyKind === input.journeyKind) {
      catalogByKey.set(entry.templateKey, entry);
    }
  }

  const existingKeySet = new Set(input.existingTemplateKeys);
  const missingTemplateKeys = input.catalog
    .filter((entry) => entry.journeyKind === input.journeyKind && !existingKeySet.has(entry.templateKey))
    .map((entry) => entry.templateKey);
  const allowedKeySet = new Set(missingTemplateKeys);

  // Zero-PII structured JSON prompt (counts, enums, and closed catalog keys only).
  const payload = {
    todayIso: input.todayIso,
    journeyKind: input.journeyKind,
    totalItems: input.totalItems,
    completedItems: input.completedItems,
    overdueItems: input.overdueItems,
    presentMilestones: [...input.presentMilestones],
    missingMilestones: deterministic.missingMilestones,
    presentCategories: [...input.presentCategories],
    missingCategories: deterministic.missingCategories,
    overdueByMilestone: input.overdueByMilestone,
    missingTemplateKeys,
  };
  const prompt = JSON.stringify(payload);

  if (forbidden.length > 0 && findForbiddenLeaks(prompt, forbidden).length > 0) {
    throw new PayrollPromptLeakError();
  }

  let generated: { output: HrJourneyAuditAiOutput | null; usage?: AiUsage | undefined };
  try {
    generated = await options.generate({
      system: journeyAuditInstructions(input.language),
      prompt,
    });
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    const reason = classifyProviderCatch(error);
    if (reason) {
      return {
        summary: null,
        deterministic,
        proposals: deterministic.proposals,
        usedAi: false,
        ai: { ok: false, reason },
      };
    }
    throw error;
  }

  if (generated.usage) options.onUsage?.(generated.usage);

  const aiKeys = Array.isArray(generated.output?.proposedTemplateKeys)
    ? generated.output.proposedTemplateKeys
    : [];
  const pickedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of aiKeys) {
    if (typeof key !== 'string') continue;
    if (!allowedKeySet.has(key) || seen.has(key)) continue;
    const entry = catalogByKey.get(key);
    if (!entry || entry.journeyKind !== input.journeyKind) continue;
    seen.add(key);
    pickedKeys.push(key);
    if (pickedKeys.length >= HR_JOURNEY_AUDIT_MAX_PROPOSALS) break;
  }

  const proposals: HrJourneyProposalFact[] =
    pickedKeys.length > 0
      ? pickedKeys.map((key) => {
          const entry = catalogByKey.get(key)!;
          return {
            templateKey: entry.templateKey,
            journeyKind: entry.journeyKind,
            milestone: entry.milestone,
            category: entry.category,
            ownerRole: entry.ownerRole,
            isSensitive: entry.isSensitive,
            title: input.language === 'en' ? entry.titleEn : entry.titleVi,
            description: input.language === 'en' ? entry.descriptionEn : entry.descriptionVi,
            suggestedOffsetDays: entry.offsetDays,
            reason: proposalReason(entry.milestone, entry.category, input.language),
          };
        })
      : deterministic.proposals;

  // Compose server-computed counts (reflecting the exact final proposals list) with the zero-number AI focus note.
  const serverSummary = buildDeterministicSummary(
    input,
    deterministic.missingCategories.length,
    proposals.length,
  );
  const maxNoteChars = Math.min(
    HR_JOURNEY_AUDIT_AI_NOTE_MAX_CHARS,
    HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS - serverSummary.length - 1,
  );
  const aiNote = verifyQualitativeNote(generated.output?.summary, forbidden, maxNoteChars);
  if (!aiNote) {
    return {
      summary: null,
      deterministic,
      proposals: deterministic.proposals,
      usedAi: false,
      ai: { ok: false, reason: 'refused' },
    };
  }

  return {
    summary: `${serverSummary} ${aiNote}`,
    deterministic,
    proposals,
    usedAi: true,
    ai: { ok: true, reason: 'ok' },
  };
}
