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
const RATIO_RE =
  /(\d+(?:[.,]\d+)?)(?:\s*\/\s*|\s+(?:(?:bước|mục|việc|steps?|items?|tasks?)\s+)?(?:out\s+of(?:\s+(?:the|all))?|of(?:\s+(?:the|all))?|trên(?:\s+tổng(?:\s+số)?)?|trong(?:\s+(?:tổng\s+)?số)?)\s+)(\d+(?:[.,]\d+)?)/giu;

// Reject spelled-out counts in Vietnamese/English next to journey count nouns (0 to 2 intervening words).
// Omits bare "không"/"no" and excludes "một số" ("some") so ordinary phrasing stays allowed.
const SPELLED_COUNT_NOUN_RE =
  /(?<![\p{L}\p{N}])(?:một(?!\s+số(?![\p{L}\p{N}]))|mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|vài|chục|trăm|nghìn|ngàn|triệu|tỷ|tỉ|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|dozen|hundred|thousand|million|billion)(?:-[\p{L}]+)?(?:(?:\s+|-)[\p{L}-]+){0,2}(?:\s+|-)(?:bước|mục|nhóm|mốc|việc|đề\s+xuất|quá\s+hạn|overdue|steps?|items?|tasks?|categor(?:y|ies)|milestones?|proposals?)(?![\p{L}\p{N}])/iu;

const NUM_TOKEN = '(\\d{1,3}(?:[.,]\\d{3})+|\\d+(?:[.,]\\d+)?)';
const ONB_MS = '(?:1|30|60|90)';
const ONB_MS_RANGE_SEP = '\\s*[-/\u2013]\\s*';
const ONB_MS_LIST_SEP =
  '(?:\\s*[-/\u2013]\\s*|\\s*,\\s*(?:(?:và|va|and|or|hoặc|hoac)\\s+)?|\\s+(?:đến|den|to|và|va|and|or|hoặc|hoac)\\s+)';
// Safe trailing boundary for comma/conjunction milestone lists so "Day 1, 30 tasks are overdue" is never stripped,
// while "Day 30, 60, and 90 milestones are missing." stays intact without backtracking to a partial list.
const SAFE_LIST_TAIL =
  `(?!(?:${ONB_MS_LIST_SEP}${ONB_MS}))(?=$|[,.;:()!?\\]"']|\\s+(?:ở|o|tại|tai|của|cua|để|de|cho|in|at|for|to|of|mốc\\s+(?:còn\\s+)?thiếu|milestones?\\s+(?:are\\s+)?missing|milestones?\\s+chưa\\s+có|còn\\s+thiếu|chưa\\s+có)(?![\\p{L}\\p{N}]))`;

const ONBOARDING_MILESTONE_SINGLE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:mốc\\s+ngày|mốc|ngày|days?)\\s+${ONB_MS}(?![\\p{L}\\p{N}])(?!\\s+(?:bước|mục|nhóm|việc|đề\\s+xuất|steps?|items?|tasks?|categor(?:y|ies)|proposals?)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const ONBOARDING_MILESTONE_RANGE_PREFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:mốc\\s+ngày|mốc|ngày|days?)\\s+${ONB_MS}(?:${ONB_MS_RANGE_SEP}${ONB_MS}){1,3}(?![\\p{L}\\p{N}])(?!\\s+(?:bước|mục|nhóm|việc|đề\\s+xuất|steps?|items?|tasks?|categor(?:y|ies)|proposals?|quá\\s+hạn|overdue)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const ONBOARDING_MILESTONE_LIST_PREFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:mốc\\s+ngày|mốc|ngày|days?)\\s+${ONB_MS}(?:${ONB_MS_LIST_SEP}${ONB_MS}){1,3}${SAFE_LIST_TAIL}`,
  'giu',
);
const ONBOARDING_MILESTONE_SUFFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${ONB_MS}(?:(?:${ONB_MS_LIST_SEP}${ONB_MS}){1,3})?[-\\s]+(?:ngày|days?)(?![\\p{L}\\p{N}])(?!\\s+(?:bước|mục|nhóm|việc|đề\\s+xuất|steps?|items?|tasks?|categor(?:y|ies)|proposals?)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const LATE_WORDS = '(?:quá\\s+hạn|overdue|trễ|chậm|muộn|late|delayed|past\\s+due)';
const SUFFIX_OVERDUE_BEFORE_RE = new RegExp(
  `${LATE_WORDS}\\s*(?:[:=]\\s*)?(?:[\\p{L}-]+\\s+){0,3}$`,
  'iu',
);
const SUFFIX_OVERDUE_AFTER_RE = new RegExp(
  `^(?:[-/\\s]+(?:[\\p{L}-]+\\s+){0,3})?${LATE_WORDS}(?![\\p{L}\\p{N}])`,
  'iu',
);
const OVERDUE_BY_MILESTONE_RE = new RegExp(
  `${NUM_TOKEN}\\s+(?:(?:quá\\s+hạn|overdue)\\s+)?(?:(?:bước|mục|việc|steps?|items?|tasks?)\\s+)?(?:(?:đang|are|is)\\s+)?(?:(?:quá\\s+hạn|overdue)\\s+)?(?:ở|tại|at|on)\\s+(?:mốc\\s+ngày|mốc|ngày|day)\\s+(1|30|60|90)(?![\\p{L}\\p{N}])`,
  'giu',
);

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

const GAP_WORD = '(?!(?:và|va|and|nhưng|but|or|hoặc|hoac|còn|với|with)(?![\\p{L}\\p{N}]))[\\p{L}-]+';
const OVERDUE_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+${GAP_WORD}){0,3}\\s+(?:quá\\s+hạn|overdue)(?![\\p{L}\\p{N}])`,
  'giu',
);
const OVERDUE_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:quá\\s+hạn|overdue)(?:\\s+${GAP_WORD}){0,3}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const PROPOSAL_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+(?!(?:nhóm|việc|categor(?:y|ies)|mốc|milestones?)(?![\\p{L}\\p{N}]))${GAP_WORD}){0,3}\\s+(?:đề\\s+xuất|proposals?|proposed)(?![\\p{L}\\p{N}])`,
  'giu',
);
const PROPOSAL_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:đề\\s+xuất|proposals?)(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const COMPLETED_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?<!chưa\\s)(?<!không\\s)(?<!not\\s)(?:hoàn\\s+thành|completed)(?:\\s+${GAP_WORD}){0,3}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const COMPLETED_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}((?:\\s+[\\p{L}-]+){0,3})\\s+(?:hoàn\\s+thành|completed)(?![\\p{L}\\p{N}])`,
  'giu',
);
const NEGATION_WORD_RE = /(?<![\p{L}\p{N}])(?:chưa|không|not|no|uncompleted|incomplete)(?![\p{L}\p{N}])/iu;
const REMAINING_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,3}\\s+(?:chưa(?:\\s+được)?\\s+hoàn\\s+thành|not(?:\\s+yet)?\\s+completed|incomplete|uncompleted|remaining|remains?|còn\\s+lại)(?![\\p{L}\\p{N}])`,
  'giu',
);
const REMAINING_BEFORE_NOUN_RE = new RegExp(
  `${NUM_TOKEN}\\s+(?:remaining|incomplete|uncompleted)\\s+(?:bước|mục|việc|steps?|items?|tasks?)(?![\\p{L}\\p{N}])`,
  'giu',
);
const REMAINING_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])còn(?:\\s+lại)?\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,1}\\s+(?:bước|mục|việc|steps?|items?|tasks?)(?![\\p{L}\\p{N}])(?!\\s+(?:[\\p{L}-]+\\s+){0,2}(?:quá\\s+hạn|overdue|đề\\s+xuất|proposals?|đã\\s+hoàn\\s+thành|completed)(?![\\p{L}\\p{N}]))`,
  'giu',
);
const REMAINING_COMPLETION_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:chưa(?:\\s+được)?\\s+hoàn\\s+thành|not(?:\\s+yet)?\\s+completed)(?:\\s+${GAP_WORD}){0,2}(?:\\s*[:=]\\s*|\\s+)${NUM_TOKEN}(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:thiếu|missing)\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:nhóm|categor(?:y|ies))(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:nhóm|categor(?:y|ies))(?:\\s+[\\p{L}-]+){0,2}\\s+(?:thiếu|missing)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_CATEGORY_ADJ_RE = new RegExp(
  `${NUM_TOKEN}\\s+missing\\s+(?:[\\p{L}-]+\\s+){0,2}categor(?:y|ies)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_MILESTONE_AFTER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:thiếu|missing)\\s+${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:mốc|milestones?)(?![\\p{L}\\p{N}])`,
  'giu',
);
const MISSING_MILESTONE_BEFORE_RE = new RegExp(
  `${NUM_TOKEN}(?:\\s+[\\p{L}-]+){0,2}\\s+(?:mốc|milestones?)(?:\\s+[\\p{L}-]+){0,2}\\s+(?:thiếu|missing)(?![\\p{L}\\p{N}])`,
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
  proposalCount: number;
  countNumbers: ReadonlySet<string>;
  overdueNumbers: ReadonlySet<string>;
  overdueByMilestone: Readonly<Record<string, number>>;
  allowOnboardingMilestones: boolean;
}

function buildJourneyGrounding(
  input: HrJourneyAuditFactInput,
  deterministic: HrJourneyAuditDeterministicBrief,
  proposalCount: number,
): JourneyGrounding {
  const countNumbers = new Set<string>();
  const overdueNumbers = new Set<string>();
  const addCount = (n: number): void => {
    if (Number.isInteger(n) && n >= 0) {
      countNumbers.add(String(n));
    }
  };
  const addOverdue = (n: number): void => {
    if (Number.isInteger(n) && n >= 0) {
      const s = String(n);
      overdueNumbers.add(s);
      countNumbers.add(s);
    }
  };
  const remainingItems = Math.max(0, input.totalItems - input.completedItems);
  addCount(input.totalItems);
  addCount(input.completedItems);
  addOverdue(input.overdueItems);
  addCount(deterministic.missingMilestones.length);
  addCount(deterministic.missingCategories.length);
  addCount(proposalCount);
  for (const count of Object.values(input.overdueByMilestone)) {
    addOverdue(count);
  }
  return {
    completedItems: input.completedItems,
    totalItems: input.totalItems,
    remainingItems,
    missingCategoryCount: deterministic.missingCategories.length,
    missingMilestoneCount: deterministic.missingMilestones.length,
    proposalCount,
    countNumbers,
    overdueNumbers,
    overdueByMilestone: input.overdueByMilestone,
    allowOnboardingMilestones: input.journeyKind === 'onboarding',
  };
}

function hasUngroundedNumber(text: string, grounding: JourneyGrounding): boolean {
  const normalized = safeNormalize(text, 'NFKC');
  if (NON_ASCII_NUMBER_RE.test(normalized)) return true;
  if (SPELLED_COUNT_NOUN_RE.test(normalized)) return true;

  let rest = normalized;
  if (grounding.allowOnboardingMilestones) {
    // Bind "<n> ... ở/tại/at/on ngày/day <m>" to the exact overdueByMilestone entry before stripping milestone text.
    // Run on a copy with ratios stripped so "1/3 bước ở ngày 1" or "1 trên 3 bước ở ngày 1" never misreads denominator 3 as a count.
    const restNoRatios = rest.replace(RATIO_RE, ' ; ');
    for (const match of restNoRatios.matchAll(OVERDUE_BY_MILESTONE_RE)) {
      const countToken = match[1];
      const dayToken = match[2];
      if (!countToken || !dayToken) return true;
      const expected = grounding.overdueByMilestone[`day_${dayToken}`] ?? 0;
      if (countToken !== String(expected)) return true;
    }

    // Strip ranges and safe-terminated lists before single milestone literals so "ngày 1-90" or "days 30, 60, and 90." stay intact
    // while "Day 1, 30 tasks are overdue" and "30-60 days overdue" are preserved for validation.
    rest = rest
      .replace(ONBOARDING_MILESTONE_RANGE_PREFIX_RE, ' ; ')
      .replace(ONBOARDING_MILESTONE_LIST_PREFIX_RE, ' ; ');
    rest = stripSafeOnboardingSuffixMilestones(rest);
    rest = rest.replace(ONBOARDING_MILESTONE_SINGLE_RE, ' ; ');
  }

  // Every ratio ("a/b", "a of b", "a out of b", "a trên b", "a trong (tổng) số b") must match completedItems/totalItems exactly.
  const expectedCompleted = String(grounding.completedItems);
  const expectedTotal = String(grounding.totalItems);
  const ratioMatches = [...rest.matchAll(RATIO_RE)];
  for (const match of ratioMatches) {
    if (match[1] !== expectedCompleted || match[2] !== expectedTotal) {
      return true;
    }
  }
  // Use clause delimiter ";" so wider gap regexes never bridge across stripped ratios.
  rest = rest.replace(RATIO_RE, ' ; ');

  // Explicit remaining counts ("Còn 2 bước.", "2 bước chưa được hoàn thành.", "2 steps remain.") must equal totalItems - completedItems.
  const expectedRemaining = String(grounding.remainingItems);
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

  // Non-ratio numbers bound to "hoàn thành" / "completed" (either side) must match completedItems,
  // except negated forms which must match remainingItems.
  for (const match of rest.matchAll(COMPLETED_AFTER_RE)) {
    if (match[1] !== expectedCompleted) return true;
  }
  for (const match of rest.matchAll(COMPLETED_BEFORE_RE)) {
    const gap = match[2] ?? '';
    const expected = NEGATION_WORD_RE.test(gap) ? expectedRemaining : expectedCompleted;
    if (match[1] !== expected) return true;
  }

  // Numbers in "thiếu/missing <n> nhóm/category" or "<n> nhóm/category ... thiếu/missing" (and milestones) must match exact missing counts.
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

  // Numbers adjacent to "quá hạn" / "overdue" must match overdueItems or overdueByMilestone values.
  for (const match of rest.matchAll(OVERDUE_BEFORE_RE)) {
    const token = match[1];
    if (!token || !grounding.overdueNumbers.has(token)) return true;
  }
  for (const match of rest.matchAll(OVERDUE_AFTER_RE)) {
    const token = match[1];
    if (!token || !grounding.overdueNumbers.has(token)) return true;
  }

  // Numbers adjacent to "đề xuất" / "proposal(s)" must match the final returned proposal count.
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
