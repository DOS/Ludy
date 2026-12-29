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
      `1 to 2 plain factual sentences summarizing missing checklist milestones/categories and overdue count (max ${HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS} chars). Zero names, zero emails, zero phones, zero IDs, zero money amounts, zero em dashes.`,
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
// Factual progress ratios like "Đã hoàn thành 1/2 bước" are allowed; self-attributed or auto-completion claims are blocked.
const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?|automatically\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?(?:\s+and\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?)?|i\s+(?:have\s+)?(?:approved|added|completed|removed|deleted|created)\b|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|hoàn\s{1,4}thành|xóa|đánh\s{1,4}dấu)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|hoàn\s{1,4}thành|xóa)|đã\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|xóa|đánh\s{1,4}dấu\s{1,4}hoàn\s{1,4}thành)|(?:tôi|mình|em|ly|ai|hệ\s{1,4}thống)\s{1,4}đã\s{1,4}hoàn\s{1,4}thành|đã\s{1,4}hoàn\s{1,4}thành\s{1,4}(?:giúp(?:\s{1,4}(?:bạn|anh|chị|em|hr|người\s{1,4}dùng))?|thay\s{1,4}(?:bạn|anh|chị|em|hr|người\s{1,4}dùng|cho)))(?![\p{L}\p{N}])/iu;

const NUMBER_TOKEN_RE = /\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?/gu;
const NON_ASCII_NUMBER_RE = /(?![0-9])\p{N}/u;
const NUM_TOKEN = '(\\d{1,3}(?:[.,]\\d{3})+|\\d+(?:[.,]\\d+)?)';

function foldVi(text: string): string {
  return safeNormalize(text, 'NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

// All contextual grounding patterns below run on diacritic-folded text (foldVi) so accented and unaccented Vietnamese
// are checked identically without altering the returned summary text.
const RATIO_RE =
  /(\d+(?:[.,]\d+)?)(?:\s*\/\s*|\s+(?:(?:buoc|muc|viec|steps?|items?|tasks?)\s+)?(?:out\s+of(?:\s+(?:the|all))?|of(?:\s+(?:the|all))?|tren(?:\s+tong(?:\s+so)?)?|trong(?:\s+(?:tong\s+)?so)?)\s+)(\d+(?:[.,]\d+)?)/giu;
const DONE_WORDS = '(?:hoan\\s+thanh|hoan\\s+tat|xong|completed|done|finished)';
const PENDING_DONE_MOD = '(?:can|phai|cho|to\\s+be|needs?\\s+to\\s+be)';
const LATE_WORDS = '(?:qua\\s+han|tre\\s+han|overdue|tre|cham|muon|late|delayed|past\\s+due)';
const RATIO_COMPLETED_CTX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?<!chua\\s)(?<!chua\\sduoc\\s)(?<!khong\\s)(?<!can\\s)(?<!phai\\s)(?<!cho\\s)(?<!to\\sbe\\s)(?<!not\\s)(?<!not\\syet\\s)(?:da\\s+)?${DONE_WORDS}(?![\\p{L}\\p{N}])`,
  'iu',
);
const RATIO_REMAINING_CTX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:chua(?:\\s+duoc)?|not(?:\\s+yet)?|${PENDING_DONE_MOD})\\s+${DONE_WORDS}|con\\s+lai|incomplete|uncompleted|remain(?:s|ing)?)(?![\\p{L}\\p{N}])`,
  'iu',
);
const RATIO_OVERDUE_CTX_RE = new RegExp(`(?<![\\p{L}\\p{N}])${LATE_WORDS}(?![\\p{L}\\p{N}])`, 'iu');
const RATIO_CONJUNCTION_SPLIT_RE = /(?<![\p{L}\p{N}])(?:va|and|nhung|but|voi|with)(?![\p{L}\p{N}])/iu;

// Reject spelled-out counts in Vietnamese/English next to journey count nouns (0 to 2 intervening words).
// Run diacritic-sensitive Vietnamese words on NFC text so "làm việc", "từ mốc", "công ty", "tổ chức", "trình bày", and "ngân hàng" stay allowed;
// run only unambiguous forms on diacritic-folded text.
const SPELLED_COUNT_NOUN_NFC_RE =
  /(?<![\p{L}\p{N}])(?:một(?!\s+số(?![\p{L}\p{N}]))|mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|vài|chục|trăm|nghìn|ngàn|triệu|tỷ|tỉ)(?:-[\p{L}]+)?(?:(?:\s+|-)[\p{L}-]+){0,2}(?:\s+|-)(?:bước|mục|nhóm|mốc|việc|đề\s+xuất|quá\s+hạn|trễ\s+hạn|buoc|muc|nhom|moc|viec|de\s+xuat|qua\s+han|tre\s+han|overdue|late|steps?|items?|tasks?|categor(?:y|ies)|milestones?|proposals?)(?![\p{L}\p{N}])/iu;
const SPELLED_COUNT_NOUN_FOLDED_RE =
  /(?<![\p{L}\p{N}])(?:mot(?!\s+so(?![\p{L}\p{N}]))|hai|ba|bon|chin|muoi|tram|nghin|trieu|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)(?:-[\p{L}]+)?(?:(?:\s+|-)[\p{L}-]+){0,2}(?:\s+|-)(?:buoc|muc|nhom|moc|viec|de\s+xuat|qua\s+han|tre\s+han|overdue|late|steps?|items?|tasks?|categor(?:y|ies)|milestones?|proposals?)(?![\p{L}\p{N}])/iu;

const ONB_MS = '(?:1|30|60|90)';
const ONB_MS_RANGE_SEP = '\\s*[-/\u2013]\\s*';
const ONB_MS_LIST_SEP =
  '(?:\\s*[-/\u2013]\\s*|\\s*,\\s*(?:(?:va|and|or|hoac)\\s+)?|\\s+(?:den|to|va|and|or|hoac)\\s+)';
// Safe trailing boundary for comma/conjunction milestone lists so "Day 1, 30 tasks are overdue" is never stripped,
// while "Day 30, 60, and 90 milestones are missing." and "Thieu moc ngay 30, 60 va 90, 1 buoc qua han." stay intact.
const SAFE_LIST_TAIL =
  `(?!(?:${ONB_MS_LIST_SEP}${ONB_MS}(?![\\p{L}\\p{N}])(?!\\s*/|\\s+(?:buoc|muc|nhom|viec|de\\s+xuat|qua\\s+han|overdue|steps?|items?|tasks?|categor(?:y|ies)|proposals?)(?![\\p{L}\\p{N}]))))(?=$|[,.;:()!?\\]"']|\\s+(?:o|tai|cua|de|cho|in|at|for|to|of|moc\\s+(?:con\\s+)?thieu|milestones?\\s+(?:are\\s+)?missing|milestones?\\s+chua\\s+co|con\\s+thieu|chua\\s+co)(?![\\p{L}\\p{N}]))`;

const ONBOARDING_MILESTONE_SINGLE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|days?)\\s+${ONB_MS}(?![\\p{L}\\p{N}])(?!\\s+(?:buoc|muc|nhom|viec|de\\s+xuat|steps?|items?|tasks?|categor(?:y|ies)|proposals?)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const ONBOARDING_MILESTONE_RANGE_PREFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|days?)\\s+${ONB_MS}(?:${ONB_MS_RANGE_SEP}${ONB_MS}){1,3}(?![\\p{L}\\p{N}])(?!\\s+(?:buoc|muc|nhom|viec|de\\s+xuat|steps?|items?|tasks?|categor(?:y|ies)|proposals?|qua\\s+han|overdue)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const ONBOARDING_MILESTONE_LIST_PREFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|days?)\\s+${ONB_MS}(?:${ONB_MS_LIST_SEP}${ONB_MS}){1,3}${SAFE_LIST_TAIL}`,
  'giu',
);
const ONBOARDING_MILESTONE_SUFFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${ONB_MS}(?:(?:${ONB_MS_LIST_SEP}${ONB_MS}){1,3})?[-\\s]+(?:ngay|days?)(?![\\p{L}\\p{N}])(?!\\s+(?:buoc|muc|nhom|viec|de\\s+xuat|steps?|items?|tasks?|categor(?:y|ies)|proposals?)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const SUFFIX_OVERDUE_BEFORE_RE = new RegExp(
  `${LATE_WORDS}\\s*(?:[:=]\\s*)?(?:[\\p{L}-]+\\s+){0,3}$`,
  'iu',
);
const SUFFIX_OVERDUE_AFTER_RE = new RegExp(
  `^(?:[-/\\s]+(?:[\\p{L}-]+\\s+){0,3})?${LATE_WORDS}(?![\\p{L}\\p{N}])`,
  'iu',
);

const GAP_WORD = '(?!(?:va|and|nhung|but|or|hoac|con|voi|with)(?![\\p{L}\\p{N}]))[\\p{L}-]+';
const MISSING_MILESTONE_DAY_RE =
  /(?<![\p{L}\p{N}])(?:thieu|missing)\s+(?:moc\s+ngay|moc|ngay|day)\s+(1|30|60|90)(?![\p{L}\p{N}])/giu;
const OVERDUE_MILESTONE_ONLY_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|day)\\s+(1|30|60|90)(?![\\p{L}\\p{N}])\\s*(?:[:]|\\s+(?:co|has|is|are|dang))?\\s*${LATE_WORDS}(?![\\p{L}\\p{N}])`,
  'giu',
);
const OVERDUE_BY_MILESTONE_COUNT_FIRST_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+${GAP_WORD}){0,3}(?:\\s+(?:dang|are|is))?(?:\\s+${LATE_WORDS})?\\s+(?:o|tai|at|on)\\s+(?:moc\\s+ngay|moc|ngay|day)\\s+(1|30|60|90)(?![\\p{L}\\p{N}])`,
  'giu',
);
const OVERDUE_BY_MILESTONE_MS_FIRST_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|day)\\s+(1|30|60|90)(?![\\p{L}\\p{N}])\\s*(?:[:]|\\s+(?:co|has|is|are))?\\s*${NUM_TOKEN}(?:\\s+${GAP_WORD}){0,3}\\s+${LATE_WORDS}(?![\\p{L}\\p{N}])`,
  'giu',
);
const OVERDUE_BY_MILESTONE_MS_LATE_FIRST_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:moc\\s+ngay|moc|ngay|day)\\s+(1|30|60|90)(?![\\p{L}\\p{N}])\\s*(?:[:]|\\s+(?:co|has|is|are))?\\s*${LATE_WORDS}(?:\\s+${GAP_WORD}){0,2}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);

function hasOverdueContextForMatch(text: string, start: number, end: number): boolean {
  const matched = text.slice(start, end);
  if (RATIO_OVERDUE_CTX_RE.test(matched)) return true;
  // Same clause (bounded by punctuation and conjunctions so "1 buoc qua han va 2 de xuat o ngay 30" does not leak).
  const rawClauseBefore = text.slice(0, start).split(/[,.;:!?]/).pop() ?? '';
  const rawClauseAfter = (text.slice(end).split(/[,.;:!?]/)[0] ?? '').slice(0, 40);
  const clauseBefore = rawClauseBefore.slice(-40).split(RATIO_CONJUNCTION_SPLIT_RE).pop() ?? '';
  const clauseAfter = rawClauseAfter.split(RATIO_CONJUNCTION_SPLIT_RE)[0] ?? '';
  if (RATIO_OVERDUE_CTX_RE.test(clauseBefore) || RATIO_OVERDUE_CTX_RE.test(clauseAfter)) {
    return true;
  }
  // Enclosing parenthetical preceded by an overdue label, e.g. "5 qua han (1 o ngay 1, 4 o ngay 30)".
  const openIdx = text.lastIndexOf('(', start);
  const closeBetween = openIdx >= 0 ? text.indexOf(')', openIdx) : -1;
  if (openIdx >= 0 && (closeBetween === -1 || closeBetween >= end)) {
    const beforeParen = text.slice(Math.max(0, openIdx - 32), openIdx);
    if (RATIO_OVERDUE_CTX_RE.test(beforeParen)) return true;
  }
  return false;
}

function stripSafeOnboardingSuffixMilestones(text: string): string {
  return text.replace(ONBOARDING_MILESTONE_SUFFIX_RE, (match, offset: number, full: string) => {
    const before = full.slice(Math.max(0, offset - 24), offset);
    const after = full.slice(offset + match.length, offset + match.length + 24);
    if (SUFFIX_OVERDUE_BEFORE_RE.test(before) || SUFFIX_OVERDUE_AFTER_RE.test(after)) {
      return match;
    }
    return ' ; ';
  });
}

const OVERDUE_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+${GAP_WORD}){0,3}\\s+${LATE_WORDS}(?![\\p{L}\\p{N}])`,
  'giu',
);
const OVERDUE_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${LATE_WORDS}(?:\\s+${GAP_WORD}){0,3}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const PROPOSAL_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+(?!(?:nhom|viec|categor(?:y|ies)|moc|milestones?)(?![\\p{L}\\p{N}]))${GAP_WORD}){0,3}\\s+(?:de\\s+xuat|proposals?|proposed)(?![\\p{L}\\p{N}])`,
  'giu',
);
const PROPOSAL_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:de\\s+xuat|proposals?)(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const COMPLETED_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?<!chua\\s)(?<!chua\\sduoc\\s)(?<!khong\\s)(?<!can\\s)(?<!phai\\s)(?<!cho\\s)(?<!to\\sbe\\s)(?<!not\\s)(?<!not\\syet\\s)${DONE_WORDS}(?:\\s+${GAP_WORD}){0,3}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const COMPLETED_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}((?:\\s+[\\p{L}-]+){0,3})\\s+${DONE_WORDS}(?![\\p{L}\\p{N}])`,
  'giu',
);
const NON_COMPLETED_MOD_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:chua|khong|not|no|uncompleted|incomplete|${PENDING_DONE_MOD})(?![\\p{L}\\p{N}])`,
  'iu',
);
const REMAINING_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+${GAP_WORD}){0,3}\\s+(?:(?:chua(?:\\s+duoc)?|not(?:\\s+yet)?|${PENDING_DONE_MOD})\\s+${DONE_WORDS}|incomplete|uncompleted|remaining|remains?|con\\s+lai)(?![\\p{L}\\p{N}])`,
  'giu',
);
const REMAINING_BEFORE_NOUN_RE = new RegExp(
  `${NUM_TOKEN}\\s+(?:remaining|incomplete|uncompleted)\\s+(?:buoc|muc|viec|steps?|items?|tasks?)(?![\\p{L}\\p{N}])`,
  'giu',
);
const REMAINING_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])con(?:\\s+lai)?\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,1}\\s+(?:buoc|muc|viec|steps?|items?|tasks?)(?![\\p{L}\\p{N}])(?!\\s+(?:[\\p{L}-]+\\s+){0,2}(?:${LATE_WORDS}|de\\s+xuat|proposals?|da\\s+${DONE_WORDS})(?![\\p{L}\\p{N}]))`,
  'giu',
);
const REMAINING_COMPLETION_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:chua(?:\\s+duoc)?|not(?:\\s+yet)?|${PENDING_DONE_MOD})\\s+${DONE_WORDS})(?:\\s+${GAP_WORD}){0,2}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:thieu|missing)\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:nhom|categor(?:y|ies))(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:nhom|categor(?:y|ies))(?:\\s+[\\p{L}-]+){0,2}\\s+(?:thieu|missing)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_ADJ_RE = new RegExp(
  `${NUM_TOKEN}\\s+missing\\s+(?:[\\p{L}-]+\\s+){0,2}categor(?:y|ies)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_MILESTONE_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:thieu|missing)\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:moc|milestones?)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_MILESTONE_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:moc|milestones?)(?:\\s+[\\p{L}-]+){0,2}\\s+(?:thieu|missing)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_MILESTONE_ADJ_RE = new RegExp(
  `${NUM_TOKEN}\\s+missing\\s+(?:[\\p{L}-]+\\s+){0,2}milestones?(?![\\p{L}\\p{N}])`,
  'giu',
);

interface JourneyGrounding {
  completedItems: number;
  totalItems: number;
  remainingItems: number;
  missingCategoryCount: number;
  missingMilestoneCount: number;
  missingMilestones: ReadonlySet<string>;
  proposalCount: number;
  overdueItems: number;
  countNumbers: ReadonlySet<string>;
  overdueByMilestone: Readonly<Record<string, number>>;
  allowOnboardingMilestones: boolean;
}

function buildJourneyGrounding(
  input: HrJourneyAuditFactInput,
  deterministic: HrJourneyAuditDeterministicBrief,
  proposalCount: number,
): JourneyGrounding {
  const countNumbers = new Set<string>();
  const addCount = (n: number): void => {
    if (Number.isInteger(n) && n >= 0) {
      countNumbers.add(String(n));
    }
  };
  const remainingItems = Math.max(0, input.totalItems - input.completedItems);
  addCount(input.totalItems);
  addCount(input.completedItems);
  addCount(input.overdueItems);
  addCount(deterministic.missingMilestones.length);
  addCount(deterministic.missingCategories.length);
  addCount(proposalCount);
  for (const count of Object.values(input.overdueByMilestone)) {
    addCount(count);
  }
  return {
    completedItems: input.completedItems,
    totalItems: input.totalItems,
    remainingItems,
    missingCategoryCount: deterministic.missingCategories.length,
    missingMilestoneCount: deterministic.missingMilestones.length,
    missingMilestones: new Set(deterministic.missingMilestones),
    proposalCount,
    overdueItems: input.overdueItems,
    countNumbers,
    overdueByMilestone: input.overdueByMilestone,
    allowOnboardingMilestones: input.journeyKind === 'onboarding',
  };
}

function expectedRatioNumerator(
  text: string,
  start: number,
  end: number,
  grounding: JourneyGrounding,
): string {
  // Check clause neighbors around the ratio without crossing punctuation, digits, or conjunctions.
  const rawBefore = (text.slice(0, start).match(/[^,.;:()!?\d]{0,30}$/) ?? [''])[0];
  const rawAfter = (text.slice(end).match(/^[^,.;:()!?\d]{0,30}/) ?? [''])[0];
  const before = rawBefore.split(RATIO_CONJUNCTION_SPLIT_RE).pop() ?? '';
  const after = rawAfter.split(RATIO_CONJUNCTION_SPLIT_RE)[0] ?? '';
  if (RATIO_REMAINING_CTX_RE.test(before) || RATIO_REMAINING_CTX_RE.test(after)) {
    return String(grounding.remainingItems);
  }
  if (RATIO_COMPLETED_CTX_RE.test(before) || RATIO_COMPLETED_CTX_RE.test(after)) {
    return String(grounding.completedItems);
  }
  if (RATIO_OVERDUE_CTX_RE.test(before) || RATIO_OVERDUE_CTX_RE.test(after)) {
    return String(grounding.overdueItems);
  }
  return String(grounding.completedItems);
}

function hasUngroundedNumber(text: string, grounding: JourneyGrounding): boolean {
  const normalized = safeNormalize(text, 'NFKC');
  if (NON_ASCII_NUMBER_RE.test(normalized)) return true;
  if (SPELLED_COUNT_NOUN_NFC_RE.test(safeNormalize(normalized, 'NFC'))) return true;

  let rest = foldVi(normalized);
  if (SPELLED_COUNT_NOUN_FOLDED_RE.test(rest)) return true;

  if (grounding.allowOnboardingMilestones) {
    // Verify named milestone claims ("Thieu moc ngay 1.", "Ngay 90 qua han.") before stripping milestone text.
    for (const match of rest.matchAll(MISSING_MILESTONE_DAY_RE)) {
      const dayToken = match[1];
      if (!dayToken || !grounding.missingMilestones.has(`day_${dayToken}`)) return true;
    }
    for (const match of rest.matchAll(OVERDUE_MILESTONE_ONLY_RE)) {
      const dayToken = match[1];
      if (!dayToken || (grounding.overdueByMilestone[`day_${dayToken}`] ?? 0) <= 0) return true;
    }

    // Check per-milestone overdue counts (all word orders) on an offset-preserving copy with ratios masked
    // so "1/3 buoc o ngay 1" is never misread, then strip validated milestone-overdue spans so bare overdue checks stay strict.
    const restNoRatios = rest.replace(RATIO_RE, (m) => ' '.repeat(m.length));
    const milestoneOverdueSpans: Array<[number, number]> = [];
    for (const match of restNoRatios.matchAll(OVERDUE_BY_MILESTONE_COUNT_FIRST_RE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!hasOverdueContextForMatch(restNoRatios, start, end)) continue;
      const countToken = match[1];
      const dayToken = match[2];
      if (!countToken || !dayToken) return true;
      const expected = grounding.overdueByMilestone[`day_${dayToken}`] ?? 0;
      if (countToken !== String(expected)) return true;
      milestoneOverdueSpans.push([start, end]);
    }
    for (const match of restNoRatios.matchAll(OVERDUE_BY_MILESTONE_MS_FIRST_RE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const dayToken = match[1];
      const countToken = match[2];
      if (!countToken || !dayToken) return true;
      const expected = grounding.overdueByMilestone[`day_${dayToken}`] ?? 0;
      if (countToken !== String(expected)) return true;
      milestoneOverdueSpans.push([start, end]);
    }
    for (const match of restNoRatios.matchAll(OVERDUE_BY_MILESTONE_MS_LATE_FIRST_RE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const dayToken = match[1];
      const countToken = match[2];
      if (!countToken || !dayToken) return true;
      const expected = grounding.overdueByMilestone[`day_${dayToken}`] ?? 0;
      if (countToken !== String(expected)) return true;
      milestoneOverdueSpans.push([start, end]);
    }
    if (milestoneOverdueSpans.length > 0) {
      // Mask using UTF-16 indices (matching RegExp match.index) from right to left so offsets stay valid even with emoji.
      const ordered = [...milestoneOverdueSpans].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
      let lastStart = rest.length;
      for (const [start, end] of ordered) {
        const clampedEnd = Math.min(end, lastStart);
        if (start >= clampedEnd) continue;
        rest = `${rest.slice(0, start)};${' '.repeat(clampedEnd - start - 1)}${rest.slice(clampedEnd)}`;
        lastStart = start;
      }
    }

    // Strip ranges and safe-terminated lists before single milestone literals so "ngay 1-90" or "days 30, 60, and 90." stay intact
    // while "Day 1, 30 tasks are overdue" and "30-60 days overdue" are preserved for validation.
    rest = rest
      .replace(ONBOARDING_MILESTONE_RANGE_PREFIX_RE, ' ; ')
      .replace(ONBOARDING_MILESTONE_LIST_PREFIX_RE, ' ; ');
    rest = stripSafeOnboardingSuffixMilestones(rest);
    rest = rest.replace(ONBOARDING_MILESTONE_SINGLE_RE, ' ; ');
  }

  // Every ratio ("a/b", "a of b", "a tren b", etc.) must match the denominator totalItems and context-appropriate numerator.
  const expectedTotal = String(grounding.totalItems);
  const ratioMatches = [...rest.matchAll(RATIO_RE)];
  for (const match of ratioMatches) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const expectedNum = expectedRatioNumerator(rest, start, end, grounding);
    if (match[1] !== expectedNum || match[2] !== expectedTotal) {
      return true;
    }
  }
  // Use clause delimiter ";" so wider gap regexes never bridge across stripped ratios.
  rest = rest.replace(RATIO_RE, ' ; ');

  // Explicit remaining counts ("Con 2 buoc.", "2 buoc chua duoc hoan thanh.", "2 steps remain.") must equal totalItems - completedItems.
  const expectedRemaining = String(grounding.remainingItems);
  const expectedCompleted = String(grounding.completedItems);
  for (const match of rest.matchAll(REMAINING_BEFORE_RE)) {
    if (match[1] !== expectedRemaining) return true;
  }
  rest = rest.replace(REMAINING_BEFORE_RE, ' ; ');
  for (const match of rest.matchAll(REMAINING_BEFORE_NOUN_RE)) {
    if (match[1] !== expectedRemaining) return true;
  }
  rest = rest.replace(REMAINING_BEFORE_NOUN_RE, ' ; ');
  for (const match of rest.matchAll(REMAINING_AFTER_RE)) {
    if (match[1] !== expectedRemaining) return true;
  }
  rest = rest.replace(REMAINING_AFTER_RE, ' ; ');
  for (const match of rest.matchAll(REMAINING_COMPLETION_AFTER_RE)) {
    if (match[1] !== expectedRemaining) return true;
  }
  rest = rest.replace(REMAINING_COMPLETION_AFTER_RE, ' ; ');

  // Non-ratio numbers bound to "hoan thanh" / "completed" (either side) must match completedItems,
  // except negated forms which must match remainingItems.
  for (const match of rest.matchAll(COMPLETED_AFTER_RE)) {
    if (match[1] !== expectedCompleted) return true;
  }
  for (const match of rest.matchAll(COMPLETED_BEFORE_RE)) {
    const gap = match[2] ?? '';
    const expected = NON_COMPLETED_MOD_RE.test(gap) ? expectedRemaining : expectedCompleted;
    if (match[1] !== expected) return true;
  }

  // Numbers in "thieu/missing <n> nhom/category" or "<n> nhom/category ... thieu/missing" (and milestones) must match exact missing counts.
  const expectedMissingCategories = String(grounding.missingCategoryCount);
  for (const match of rest.matchAll(MISSING_CATEGORY_AFTER_RE)) {
    if (match[1] !== expectedMissingCategories) return true;
  }
  for (const match of rest.matchAll(MISSING_CATEGORY_BEFORE_RE)) {
    if (match[1] !== expectedMissingCategories) return true;
  }
  for (const match of rest.matchAll(MISSING_CATEGORY_ADJ_RE)) {
    if (match[1] !== expectedMissingCategories) return true;
  }
  const expectedMissingMilestones = String(grounding.missingMilestoneCount);
  for (const match of rest.matchAll(MISSING_MILESTONE_AFTER_RE)) {
    if (match[1] !== expectedMissingMilestones) return true;
  }
  for (const match of rest.matchAll(MISSING_MILESTONE_BEFORE_RE)) {
    if (match[1] !== expectedMissingMilestones) return true;
  }
  for (const match of rest.matchAll(MISSING_MILESTONE_ADJ_RE)) {
    if (match[1] !== expectedMissingMilestones) return true;
  }

  // Bare overdue counts (with no milestone) must equal total overdueItems strictly.
  const expectedOverdue = String(grounding.overdueItems);
  for (const match of rest.matchAll(OVERDUE_BEFORE_RE)) {
    if (match[1] !== expectedOverdue) return true;
  }
  for (const match of rest.matchAll(OVERDUE_AFTER_RE)) {
    if (match[1] !== expectedOverdue) return true;
  }

  // Numbers adjacent to "de xuat" / "proposal(s)" must match the final returned proposal count.
  const expectedProposals = String(grounding.proposalCount);
  for (const match of rest.matchAll(PROPOSAL_BEFORE_RE)) {
    if (match[1] !== expectedProposals) return true;
  }
  for (const match of rest.matchAll(PROPOSAL_AFTER_RE)) {
    if (match[1] !== expectedProposals) return true;
  }

  const matches = rest.match(NUMBER_TOKEN_RE);
  if (!matches) return false;
  return matches.some((token) => !grounding.countNumbers.has(token));
}

function sanitizeNoEmDash(text: string): string {
  // Preserve numeric ranges written with en-dash (e.g. "ngày 1\u201390" -> "ngày 1-90") before replacing other dashes.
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

  const journeyLabel =
    input.language === 'en'
      ? input.journeyKind === 'onboarding'
        ? 'onboarding'
        : 'exit'
      : input.journeyKind === 'onboarding'
        ? 'hội nhập'
        : 'nghỉ việc';

  let summary: string;
  if (input.language === 'en') {
    summary =
      input.totalItems === 0
        ? `No ${journeyLabel} checklist items yet. ${proposals.length} starter step(s) are suggested for human review.`
        : `Completed ${input.completedItems}/${input.totalItems} ${journeyLabel} steps, ${input.overdueItems} overdue, ${missingCategories.length} missing category(ies), ${proposals.length} proposed addition(s) awaiting review.`;
  } else {
    summary =
      input.totalItems === 0
        ? `Chưa có mục checklist ${journeyLabel} nào. Đề xuất ${proposals.length} bước khởi đầu để HR duyệt trước khi thêm.`
        : `Đã hoàn thành ${input.completedItems}/${input.totalItems} bước ${journeyLabel}, ${input.overdueItems} bước quá hạn, thiếu ${missingCategories.length} nhóm việc, có ${proposals.length} đề xuất bổ sung chờ duyệt.`;
  }

  return {
    summary: sanitizeNoEmDash(summary),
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
    `You are Ly, an operational HR coworker writing a short factual checklist readiness summary in ${langName}.`,
    'Input contains ONLY anonymized aggregate counts, milestone/category enums, and closed-catalog template keys.',
    'Do not invent employee names, emails, phones, IDs, dates, or money amounts.',
    'Do not claim any checklist item was added or completed automatically; a human must approve every addition.',
    'Do not use markdown, bullet points, or em dashes.',
    'Choose proposedTemplateKeys strictly from the provided missingTemplateKeys array.',
  ].join(' ');
}

function verifySummaryLine(
  raw: string | null | undefined,
  forbidden: readonly string[],
  grounding: JourneyGrounding,
): string | null {
  if (typeof raw !== 'string') return null;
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
  if (!cleaned || cleaned.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  if (hasUngroundedMoneyOrIdToken(cleaned)) return null;
  if (hasUngroundedMoneyOrScaleWords(cleaned)) return null;
  if (hasMarkdownNoise(cleaned)) return null;
  if (hasObfuscatedContactOrLink(cleaned)) return null;
  if (hasRecruitingAddress(cleaned)) return null;
  if (hasAutonomousActionDirective(cleaned)) return null;
  if (FORBIDDEN_AUTO_MUTATE_RE.test(safeNormalize(cleaned, 'NFC'))) return null;
  // Check numeric grounding on preCleaned so en-dash ranges ("ngày 1\u201390") stay intact before sanitizeNoEmDash.
  if (hasUngroundedNumber(preCleaned, grounding)) return null;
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

  const grounding = buildJourneyGrounding(input, deterministic, proposals.length);
  const summary = verifySummaryLine(generated.output?.summary, forbidden, grounding);
  if (!summary) {
    return {
      summary: null,
      deterministic,
      proposals: deterministic.proposals,
      usedAi: false,
      ai: { ok: false, reason: 'refused' },
    };
  }

  return {
    summary,
    deterministic,
    proposals,
    usedAi: true,
    ai: { ok: true, reason: 'ok' },
  };
}
