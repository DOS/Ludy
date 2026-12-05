// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12A (#6670, S12-1): Ly's pseudonymized employee document vault & onboarding checklist gap summary (`hr.document_checklist_summary`).
// Never sends real employee names, file names, file contents, or CCCD numbers to a model (`PayrollPromptLeakError`).
// Provides 100% deterministic summary and onboarding checklist fallback when AI is off, rate-limited, or out of budget.
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks, hasRecruitingAddress } from './recruiting-coworker.ts';

export const DOC_SUMMARY_MAX_CHARS = 800;
export const DOC_CHECKLIST_ITEM_MAX_CHARS = 240;
export const DOC_CHECKLIST_MAX_ITEMS = 5;

export type HrEmployeeDocChecklistAiReason = 'ok' | 'off' | 'budget' | 'rate_limited' | 'unavailable' | 'refused';

export interface HrDocKindCountFact {
  documentKind: string;
  validCount: number;
  pendingReviewCount: number;
  expiring30dCount: number;
  expiring60dCount: number;
  expiredCount: number;
}

export interface HrDocGapEmployeeFact {
  alias: string;
  missingKinds: readonly string[];
  expiredKinds: readonly string[];
  pendingReviewKinds: readonly string[];
}

export interface HrDocDueItemFact {
  alias: string;
  documentKind: string;
  expiresOn: string;
  daysRemaining: number;
  state: 'expired' | 'expiring_soon';
}

export interface HrEmployeeDocumentChecklistInput {
  language: 'vi' | 'en';
  todayVn: string;
  totalEmployees: number;
  completeEmployees: number;
  missingAnyEmployees: number;
  missingTax08Count: number;
  missingHealthCheckCount: number;
  missingCccdCount: number;
  missingDegreeCount: number;
  pendingReviewCount: number;
  expiring30dCount: number;
  expiring60dCount: number;
  expiredCount: number;
  kindBreakdown: readonly HrDocKindCountFact[];
  gapEmployees: readonly HrDocGapEmployeeFact[];
  dueItems: readonly HrDocDueItemFact[];
}

export interface HrEmployeeDocumentChecklistOutcome {
  summary: string | null;
  checklist: string[];
  ai: {
    ok: boolean;
    reason: HrEmployeeDocChecklistAiReason;
  };
}

export const zHrEmployeeDocChecklistAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 plain factual sentences summarizing onboarding document vault completeness and expiry posture across active staff (max ${DOC_SUMMARY_MAX_CHARS} chars). Plain text only.`,
    ),
  checklist: z
    .array(z.string().max(DOC_CHECKLIST_ITEM_MAX_CHARS))
    .min(1)
    .max(DOC_CHECKLIST_MAX_ITEMS)
    .describe(
      `1 to ${DOC_CHECKLIST_MAX_ITEMS} plain factual onboarding document follow-up actions grounded in the counts and E1..En aliases (no markdown bullets or real names).`,
    ),
});
export type HrEmployeeDocChecklistAiOutput = z.infer<typeof zHrEmployeeDocChecklistAiOut>;

export type HrEmployeeDocChecklistGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrEmployeeDocChecklistAiOutput | null; usage?: AiUsage }>;

export interface SummarizeEmployeeDocChecklistOptions {
  generate?: HrEmployeeDocChecklistGenerator | null;
  aiDisabledReason?: Exclude<HrEmployeeDocChecklistAiReason, 'ok' | 'refused'>;
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const ANY_ALIAS_RE = /(?<![\p{L}\p{N}])(?:P\d{1,6}|C\d{1,6}|E\d{1,6})(?![\p{L}\p{N}])/giu;

const KIND_LABEL_VI: Record<string, string> = {
  cccd_id: 'CCCD/CMND',
  degree_certificate: 'Bằng cấp/Chứng chỉ chuyên môn',
  health_check: 'Giấy khám sức khỏe',
  tax_commitment_08: 'Cam kết thuế 08/CK-TNCN',
  prior_decision: 'Quyết định/Hồ sơ cũ',
  other: 'Tài liệu khác',
};

const KIND_LABEL_EN: Record<string, string> = {
  cccd_id: 'CCCD/National ID',
  degree_certificate: 'Degree/Professional certificate',
  health_check: 'Health check certificate',
  tax_commitment_08: 'Tax commitment 08/CK-TNCN',
  prior_decision: 'Prior labor decision',
  other: 'Other document',
};

function sanitizeNoEmDash(text: string): string {
  return text.replace(/[\u2013\u2014]/gu, '-');
}

function classifyProviderCatch(
  error: unknown,
): Exclude<HrEmployeeDocChecklistAiReason, 'ok' | 'off' | 'refused'> | null {
  if (error instanceof AiBudgetExhaustedError) {
    return 'budget';
  }
  const info = classifyAiError(error);
  if (
    info.kind === 'rate_limit' ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  ) {
    return 'rate_limited';
  }
  if (info.kind !== 'unknown' || NoObjectGeneratedError.isInstance(error)) {
    return 'unavailable';
  }
  return null;
}

export function buildDeterministicEmployeeDocumentChecklist(
  input: Pick<
    HrEmployeeDocumentChecklistInput,
    | 'totalEmployees'
    | 'completeEmployees'
    | 'missingAnyEmployees'
    | 'missingTax08Count'
    | 'missingHealthCheckCount'
    | 'missingCccdCount'
    | 'missingDegreeCount'
    | 'pendingReviewCount'
    | 'expiring30dCount'
    | 'expiring60dCount'
    | 'expiredCount'
  >,
  language: 'vi' | 'en',
): { summary: string; checklist: string[] } {
  if (language === 'en') {
    if (input.totalEmployees === 0) {
      return {
        summary: 'No active employees found in the current scope.',
        checklist: ['Add active employees to begin tracking mandatory onboarding documents.'],
      };
    }
    const summary = `${input.completeEmployees}/${input.totalEmployees} active employee(s) have a complete mandatory document set; ${input.missingAnyEmployees} have missing or expired items, ${input.pendingReviewCount} upload(s) await HR verification, ${input.expiredCount} document(s) expired, and ${input.expiring60dCount} expire within 60 days.`;
    const checklist: string[] = [];
    if (input.pendingReviewCount > 0) {
      checklist.push(`Verify ${input.pendingReviewCount} employee-submitted document(s) currently awaiting HR review.`);
    }
    if (input.missingCccdCount > 0) {
      checklist.push(`Collect CCCD/National ID records for ${input.missingCccdCount} employee(s).`);
    }
    if (input.missingHealthCheckCount > 0) {
      checklist.push(`Request valid health check certificates for ${input.missingHealthCheckCount} employee(s).`);
    }
    if (input.missingTax08Count > 0) {
      checklist.push(`Collect Form 08/CK-TNCN tax commitment files for ${input.missingTax08Count} employee(s).`);
    }
    if (input.missingDegreeCount > 0 && checklist.length < DOC_CHECKLIST_MAX_ITEMS) {
      checklist.push(`Follow up on degree/certificate files for ${input.missingDegreeCount} employee(s).`);
    }
    if ((input.expiredCount > 0 || input.expiring30dCount > 0) && checklist.length < DOC_CHECKLIST_MAX_ITEMS) {
      checklist.push(
        `Renew ${input.expiredCount} expired document(s) and ${input.expiring30dCount} document(s) expiring within 30 days.`,
      );
    }
    if (checklist.length === 0) {
      checklist.push('All active employees have verified mandatory onboarding documents with no expiries in 60 days.');
    }
    return { summary, checklist: checklist.slice(0, DOC_CHECKLIST_MAX_ITEMS) };
  }

  if (input.totalEmployees === 0) {
    return {
      summary: 'Chưa có nhân sự đang làm việc trong phạm vi đang chọn.',
      checklist: ['Thêm hồ sơ nhân sự đang làm việc để bắt đầu theo dõi danh mục tài liệu bắt buộc.'],
    };
  }
  const summary = `${input.completeEmployees}/${input.totalEmployees} nhân sự đang làm việc đã đủ hồ sơ bắt buộc; ${input.missingAnyEmployees} nhân sự còn thiếu hoặc quá hạn, ${input.pendingReviewCount} tài liệu chờ nhân sự xác minh, ${input.expiredCount} tài liệu đã quá hạn và ${input.expiring60dCount} tài liệu sắp hết hạn trong 60 ngày.`;
  const checklist: string[] = [];
  if (input.pendingReviewCount > 0) {
    checklist.push(`Rà soát và xác minh ${input.pendingReviewCount} tài liệu nhân viên tự tải lên đang chờ duyệt.`);
  }
  if (input.missingCccdCount > 0) {
    checklist.push(`Bổ sung bản sao CCCD/CMND còn thiếu cho ${input.missingCccdCount} nhân sự.`);
  }
  if (input.missingHealthCheckCount > 0) {
    checklist.push(`Thu bổ sung giấy khám sức khỏe hợp lệ cho ${input.missingHealthCheckCount} nhân sự.`);
  }
  if (input.missingTax08Count > 0) {
    checklist.push(`Nhắc nộp bản cam kết thuế 08/CK-TNCN cho ${input.missingTax08Count} nhân sự.`);
  }
  if (input.missingDegreeCount > 0 && checklist.length < DOC_CHECKLIST_MAX_ITEMS) {
    checklist.push(`Cập nhật bằng cấp hoặc chứng chỉ chuyên môn cho ${input.missingDegreeCount} nhân sự.`);
  }
  if ((input.expiredCount > 0 || input.expiring30dCount > 0) && checklist.length < DOC_CHECKLIST_MAX_ITEMS) {
    checklist.push(
      `Gia hạn ${input.expiredCount} tài liệu đã quá hạn và ${input.expiring30dCount} tài liệu sắp hết hạn trong 30 ngày.`,
    );
  }
  if (checklist.length === 0) {
    checklist.push('Tất cả nhân sự đang làm việc đều đã đủ hồ sơ bắt buộc và không có tài liệu sắp hết hạn trong 60 ngày.');
  }
  return { summary, checklist: checklist.slice(0, DOC_CHECKLIST_MAX_ITEMS) };
}

export function employeeDocumentChecklistInstructions(language: 'vi' | 'en'): string {
  return [
    'You are Ly, the HR coworker for a small business in Vietnam.',
    'Summarize the company onboarding document vault status and propose a concise document follow-up checklist for human HR to review.',
    `Write in ${LANGUAGE[language]}, plain text only with no markdown, no headings, no bullet symbols, no em/en dashes, no links, no emails, no phones, and no emoji.`,
    'Refer to employees ONLY by the supplied E1..En aliases if needed; NEVER invent real names, file names, or personal ID numbers.',
    'Only cite exact numbers, dates, document kinds, and E1..En aliases supplied in the prompt.',
    'Never instruct automatic file deletion or approval; a human HR manager always verifies documents.',
  ].join(' ');
}

function buildEmployeeDocumentChecklistPrompt(input: HrEmployeeDocumentChecklistInput): string {
  const kindLines =
    input.kindBreakdown.length > 0
      ? input.kindBreakdown.map(
          (k) =>
            `${k.documentKind}: valid=${k.validCount}, pending_review=${k.pendingReviewCount}, exp30=${k.expiring30dCount}, exp60=${k.expiring60dCount}, expired=${k.expiredCount}`,
        )
      : ['none'];
  const gapLines =
    input.gapEmployees.length > 0
      ? input.gapEmployees.map(
          (g) =>
            `${g.alias} | missing=[${g.missingKinds.join(',')}] | expired=[${g.expiredKinds.join(',')}] | pending_review=[${g.pendingReviewKinds.join(',')}]`,
        )
      : ['none'];
  const dueLines =
    input.dueItems.length > 0
      ? input.dueItems.map(
          (d) => `${d.alias} | ${d.documentKind} | ${d.state} | expires=${d.expiresOn} (${d.daysRemaining}d)`,
        )
      : ['none'];

  return [
    `Date (VN): ${input.todayVn}`,
    `Active employees: ${input.totalEmployees}`,
    `Complete mandatory checklist: ${input.completeEmployees}`,
    `Employees with gaps: ${input.missingAnyEmployees}`,
    `Missing CCCD: ${input.missingCccdCount}`,
    `Missing degree/certificate: ${input.missingDegreeCount}`,
    `Missing health check: ${input.missingHealthCheckCount}`,
    `Missing tax commitment 08/CK-TNCN: ${input.missingTax08Count}`,
    `Pending review uploads: ${input.pendingReviewCount}`,
    `Expired documents: ${input.expiredCount}`,
    `Expiring <=30d: ${input.expiring30dCount}`,
    `Expiring <=60d: ${input.expiring60dCount}`,
    `Kinds: ${kindLines.join(' ; ')}`,
    `Gaps: ${gapLines.join(' ; ')}`,
    `Due: ${dueLines.join(' ; ')}`,
    'Summarize the onboarding document posture and return 1 to 5 plain follow-up actions.',
  ].join('\n');
}

function verifyTextField(
  raw: unknown,
  maxChars: number,
  allowedFacts: readonly string[],
  allowedAliases: ReadonlySet<string>,
  forbidden: readonly string[],
): string | null {
  if (typeof raw !== 'string') return null;
  if (hasInvisibleFormat(raw) || hasMarkdownNoise(raw) || hasPromptMarkupLeak(raw)) return null;
  const cleaned = sanitizeNoEmDash(plainLine(raw, maxChars * 2));
  if (cleaned === '' || Array.from(cleaned).length > maxChars) return null;
  if (hasPromptMarkupLeak(cleaned) || hasAutonomousActionDirective(cleaned)) return null;
  if (hasObfuscatedContactOrLink(cleaned)) return null;
  if (hasUngroundedMoneyOrScaleWords(cleaned)) return null;
  if (hasUngroundedMoneyOrIdToken(cleaned, allowedFacts)) return null;

  for (const m of cleaned.normalize('NFKC').matchAll(ANY_ALIAS_RE)) {
    if (!allowedAliases.has(m[0].toUpperCase())) return null;
  }
  const bare = cleaned.normalize('NFKC').replace(ANY_ALIAS_RE, ' ');
  if (hasRecruitingAddress(bare)) return null;
  if (statedFiguresProblem(bare, allowedFacts) !== null) return null;
  if (forbidden.length > 0 && findForbiddenLeaks(cleaned, forbidden).length > 0) return null;
  return cleaned;
}

function formatDateVariants(isoDay: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(isoDay)) return isoDay ? [isoDay] : [];
  const [y, m, d] = isoDay.split('-');
  return [isoDay, `${d}/${m}/${y}`, `${Number(d)}/${Number(m)}/${y}`];
}

export function createHrEmployeeDocumentChecklistGenerator(config: AiConfig): HrEmployeeDocChecklistGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.document_checklist_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrEmployeeDocChecklistAiOut }),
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

export async function summarizeEmployeeDocumentChecklist(
  input: HrEmployeeDocumentChecklistInput,
  options: SummarizeEmployeeDocChecklistOptions = {},
): Promise<HrEmployeeDocumentChecklistOutcome> {
  if (options.aiDisabledReason) {
    return { summary: null, checklist: [], ai: { ok: false, reason: options.aiDisabledReason } };
  }
  if (!options.generate) {
    return { summary: null, checklist: [], ai: { ok: false, reason: 'off' } };
  }

  const forbidden = (options.forbidden ?? []).map((v) => v.trim()).filter((v) => v !== '');
  const gapEmployees = input.gapEmployees.slice(0, 30);
  const dueItems = input.dueItems.slice(0, 30);
  for (const g of gapEmployees) {
    if (!/^E\d+$/i.test(g.alias)) {
      throw new PayrollPromptLeakError();
    }
  }
  for (const d of dueItems) {
    if (!/^E\d+$/i.test(d.alias)) {
      throw new PayrollPromptLeakError();
    }
  }

  const sanitizedInput: HrEmployeeDocumentChecklistInput = {
    ...input,
    gapEmployees,
    dueItems,
  };
  const prompt = buildEmployeeDocumentChecklistPrompt(sanitizedInput);
  if (forbidden.length > 0) {
    const skeleton = buildEmployeeDocumentChecklistPrompt({
      ...sanitizedInput,
      gapEmployees: [],
      dueItems: [],
      kindBreakdown: [],
    });
    const staticHits = new Set(findForbiddenLeaks(skeleton, forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  let generated: { output: HrEmployeeDocChecklistAiOutput | null; usage?: AiUsage };
  try {
    generated = await options.generate({
      system: employeeDocumentChecklistInstructions(input.language),
      prompt,
    });
  } catch (error: unknown) {
    const reason = classifyProviderCatch(error);
    if (reason) {
      return { summary: null, checklist: [], ai: { ok: false, reason } };
    }
    throw error;
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const allowedAliases = new Set([
    ...gapEmployees.map((g) => g.alias.toUpperCase()),
    ...dueItems.map((d) => d.alias.toUpperCase()),
  ]);
  const allowedFacts: string[] = [
    ...formatDateVariants(input.todayVn),
    String(input.totalEmployees),
    String(input.completeEmployees),
    String(input.missingAnyEmployees),
    String(input.missingTax08Count),
    String(input.missingHealthCheckCount),
    String(input.missingCccdCount),
    String(input.missingDegreeCount),
    String(input.pendingReviewCount),
    String(input.expiring30dCount),
    String(input.expiring60dCount),
    String(input.expiredCount),
    '30',
    '60',
    '08',
    '8',
    '08/CK-TNCN',
    ...input.kindBreakdown.flatMap((k) => [
      k.documentKind,
      KIND_LABEL_VI[k.documentKind] ?? k.documentKind,
      KIND_LABEL_EN[k.documentKind] ?? k.documentKind,
      String(k.validCount),
      String(k.pendingReviewCount),
      String(k.expiring30dCount),
      String(k.expiring60dCount),
      String(k.expiredCount),
    ]),
    ...gapEmployees.flatMap((g) => [g.alias, ...g.missingKinds, ...g.expiredKinds, ...g.pendingReviewKinds]),
    ...dueItems.flatMap((d) => [
      d.alias,
      d.documentKind,
      ...formatDateVariants(d.expiresOn),
      String(d.daysRemaining),
      String(Math.abs(d.daysRemaining)),
    ]),
  ];

  const summary = verifyTextField(
    generated.output?.summary ?? null,
    DOC_SUMMARY_MAX_CHARS,
    allowedFacts,
    allowedAliases,
    forbidden,
  );
  const rawChecklist = Array.isArray(generated.output?.checklist) ? generated.output.checklist : [];
  const checklist: string[] = [];
  for (const item of rawChecklist.slice(0, DOC_CHECKLIST_MAX_ITEMS)) {
    const verified = verifyTextField(
      item,
      DOC_CHECKLIST_ITEM_MAX_CHARS,
      allowedFacts,
      allowedAliases,
      forbidden,
    );
    if (!verified) {
      return { summary: null, checklist: [], ai: { ok: false, reason: 'refused' } };
    }
    checklist.push(verified);
  }
  if (!summary || checklist.length === 0) {
    return { summary: null, checklist: [], ai: { ok: false, reason: 'refused' } };
  }
  return { summary, checklist, ai: { ok: true, reason: 'ok' } };
}
