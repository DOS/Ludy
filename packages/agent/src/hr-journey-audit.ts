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
  /(?<![\p{L}\p{N}])(?:auto-?(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?|automatically\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?(?:\s+and\s+(?:approv|add|complet|remov|delet|creat)(?:e|ed|ing)?)?|i\s+(?:have\s+)?(?:approved|added|completed|removed|deleted|created)\b|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|hoàn\s{1,4}thành|xóa|đánh\s{1,4}dấu)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|hoàn\s{1,4}thành|xóa)|đã\s{1,4}(?:duyệt|phê\s{1,4}duyệt|thêm|tạo|xóa|đánh\s{1,4}dấu\s{1,4}hoàn\s{1,4}thành)|(?:tôi|mình|ly|ai|hệ\s{1,4}thống)\s{1,4}đã\s{1,4}hoàn\s{1,4}thành)(?![\p{L}\p{N}])/iu;

function sanitizeNoEmDash(text: string): string {
  return text.replace(/[\u2014\u2013]/g, ', ');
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
): string | null {
  if (typeof raw !== 'string') return null;
  const rawNormalized = sanitizeNoEmDash(raw).trim();
  if (!rawNormalized || rawNormalized.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  const cleaned = plainLine(rawNormalized, HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS);
  if (!cleaned || cleaned.length > HR_JOURNEY_AUDIT_SUMMARY_MAX_CHARS) return null;
  if (hasInvisibleFormat(rawNormalized)) return null;
  if (hasPromptMarkupLeak(rawNormalized)) return null;
  if (hasNegativeNumberSign(rawNormalized)) return null;
  if (hasUngroundedMoneyOrIdToken(rawNormalized)) return null;
  if (hasUngroundedMoneyOrScaleWords(rawNormalized)) return null;
  if (hasMarkdownNoise(cleaned)) return null;
  if (hasObfuscatedContactOrLink(cleaned)) return null;
  if (hasRecruitingAddress(cleaned)) return null;
  if (hasAutonomousActionDirective(cleaned)) return null;
  if (FORBIDDEN_AUTO_MUTATE_RE.test(cleaned)) return null;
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

  const summary = verifySummaryLine(generated.output?.summary, forbidden);
  if (!summary) {
    return {
      summary: null,
      deterministic,
      proposals: deterministic.proposals,
      usedAi: false,
      ai: { ok: false, reason: 'refused' },
    };
  }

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

  return {
    summary,
    deterministic,
    proposals,
    usedAi: true,
    ai: { ok: true, reason: 'ok' },
  };
}
