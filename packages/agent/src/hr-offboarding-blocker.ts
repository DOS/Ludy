// SPDX-License-Identifier: AGPL-3.0-only
// Stage 27 S27-1 (#8650): Ly's zero-PII offboarding settlement hub blocker explainer (`hr.offboarding_blocker_explain`).
// Strictly reads anonymized aggregate counts, blocker totals, 03/TNCN & D02-LT readiness counts, and decimal settlement totals:
// ZERO employee names, CCCD, MST, BHXH numbers, bank accounts, entity names, or UUIDs ever enter the prompt.
// Enforces PayrollPromptLeakError + findForbiddenLeaks and provides complete deterministic VI/EN fallback when AI is off/over-budget.
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  escapePromptFences,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { amountText, statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks, hasRecruitingAddress } from './recruiting-coworker.ts';

export const OFFBOARDING_EXPLAIN_SUMMARY_MAX_CHARS = 800;
export const OFFBOARDING_EXPLAIN_HIGHLIGHT_MAX_CHARS = 240;
export const OFFBOARDING_EXPLAIN_MAX_HIGHLIGHTS = 6;
export const OFFBOARDING_EXPLAIN_NEXT_ACTION_MAX_CHARS = 220;
export const OFFBOARDING_EXPLAIN_MAX_NEXT_ACTIONS = 4;

export type HrOffboardingExplainAiStatus = 'used' | 'off' | 'over_budget' | 'error';
export type HrOffboardingExplainAiReason = 'ok' | 'off' | 'over_budget' | 'error' | 'refused';

export interface HrOffboardingExplainSourceFact {
  month: string;
  employeeCount: number;
  readyCount: number;
  blockedCount: number;
  erasedCount: number;
  estimatedFinalPayNet: string;
  unusedLeaveDays: string;
  leavePayoutEstimate: string;
  openAdvanceClawbackTotal: string;
  severanceEstimate: string;
  totalNetPayable: string;
  unreturnedAssetsCount: number;
  pendingTasksCount: number;
  pendingLeaveRequestsCount: number;
  pendingAttendanceCorrectionsCount: number;
  unconfirmedTimesheetsCount: number;
  openSalaryAdvancesCount: number;
  cert03IssuedCount: number;
  cert03EligibleCount: number;
  cert03MissingTaxCodeCount: number;
  d02ReadyCount: number;
  d02NeedsInsuranceNoCount: number;
  d02ReportedCount: number;
  settlementNotSyncedCount: number;
}

export interface HrOffboardingExplainPromptInput {
  language: 'vi' | 'en';
  source: HrOffboardingExplainSourceFact;
}

export interface HrOffboardingExplainDeterministicBrief {
  summary: string;
  highlights: string[];
  nextActions: string[];
  usedAi: false;
}

export interface HrOffboardingExplainOutcome {
  status: HrOffboardingExplainAiStatus;
  summary: string | null;
  highlights: string[];
  nextActions: string[];
  deterministic: HrOffboardingExplainDeterministicBrief;
  usedAi: boolean;
  ai: {
    ok: boolean;
    reason: HrOffboardingExplainAiReason;
  };
}

export const zHrOffboardingExplainAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 plain factual sentences summarizing monthly offboarding settlement readiness, net payable estimate, blocking items, and 03/TNCN + D02-LT readiness (max ${OFFBOARDING_EXPLAIN_SUMMARY_MAX_CHARS} chars). Use ONLY provided exact numbers. Zero employee names, zero tax codes, zero BHXH numbers, zero legal entity names, zero UUIDs.`,
    ),
  highlights: z
    .array(z.string().max(OFFBOARDING_EXPLAIN_HIGHLIGHT_MAX_CHARS))
    .max(OFFBOARDING_EXPLAIN_MAX_HIGHLIGHTS)
    .describe(
      'Up to 6 short plain-text findings covering unreturned assets, pending tasks, pending leave/attendance/timesheets, open salary advances, unsynced payroll settlement, and missing 03/TNCN tax codes or D02-LT BHXH numbers.',
    ),
  nextActions: z
    .array(z.string().max(OFFBOARDING_EXPLAIN_NEXT_ACTION_MAX_CHARS))
    .max(OFFBOARDING_EXPLAIN_MAX_NEXT_ACTIONS)
    .describe(
      'Up to 4 short human-only review actions (collect assets, approve leave/attendance, sync draft payroll settlement, collect missing MST for 03/TNCN or BHXH number for D02-LT). Never claim automatic approval, payment, or termination.',
    ),
});
export type HrOffboardingExplainAiOutput = z.infer<typeof zHrOffboardingExplainAiOut>;

export type HrOffboardingExplainGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrOffboardingExplainAiOutput | null; usage?: AiUsage | undefined }>;

export interface AskOffboardingExplainOptions {
  aiEnabled?: boolean | undefined;
  generate?: HrOffboardingExplainGenerator | null | undefined;
  aiDisabledReason?: Exclude<HrOffboardingExplainAiStatus, 'used'> | undefined;
  forbidden?: readonly string[] | undefined;
  onUsage?: ((usage: AiUsage) => void) | undefined;
}

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const FENCE_RE = /\[\/?\s{0,4}UNTRUSTED_OFFBOARDING_HUB_DATA\s{0,4}\]/iu;
const FENCE_GLOBAL_RE = /\[\/?\s{0,4}UNTRUSTED_OFFBOARDING_HUB_DATA\s{0,4}\]/giu;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const DECIMAL_RE = /^-?\d{1,15}(?:\.\d{1,4})?$/u;

const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?approv(?:e|ed|ing)|auto-?pay(?:ing)?|auto-?paid|auto-?terminat(?:e|ed|ing)|auto-?sync(?:ed|ing)?|automatically\s+(?:approved|paid|terminated|synced)|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|thanh\s{1,4}toán|chấm\s{1,4}dứt|cho\s{1,4}nghỉ\s{1,4}việc|đồng\s{1,4}bộ|khóa\s{1,4}quyền)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|chấm\s{1,4}dứt|đồng\s{1,4}bộ))(?![\p{L}\p{N}])/iu;

function dec(raw: string): DecimalValue {
  return new Decimal(raw);
}

function sanitizeNoEmDash(text: string): string {
  return text.replace(/[\u2014\u2013]/g, ', ');
}

function validateDecimal(raw: string, bucket: string[]): string {
  const s = String(raw ?? '').trim();
  bucket.push(s);
  if (!DECIMAL_RE.test(s)) throw new PayrollPromptLeakError();
  return s;
}

function validateNonNegativeInt(raw: number): number {
  if (!Number.isInteger(raw) || raw < 0) throw new PayrollPromptLeakError();
  return raw;
}

function classifyProviderCatch(
  error: unknown,
): Exclude<HrOffboardingExplainAiStatus, 'used'> | null {
  if (
    error instanceof AiBudgetExhaustedError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'AI_BUDGET_EXHAUSTED')
  ) {
    return 'over_budget';
  }
  const info = classifyAiError(error);
  if (
    info.kind !== 'unknown' ||
    NoObjectGeneratedError.isInstance(error) ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  ) {
    return 'error';
  }
  return null;
}

function formatSignedGroupedMoney(value: string, lang: 'vi' | 'en'): string {
  const d = dec(value);
  const unit = lang === 'vi' ? 'đồng' : 'VND';
  if (d.isZero()) return `0 ${unit}`;
  const absText = amountText(d.abs().toDecimalPlaces(0).toFixed(), lang);
  return d.isNegative() ? `-${absText} ${unit}` : `${absText} ${unit}`;
}

function moneyAllowedVariants(value: string): string[] {
  const d = dec(value);
  const rounded = d.toDecimalPlaces(0).toFixed();
  const absRounded = d.abs().toDecimalPlaces(0).toFixed();
  const viAbs = amountText(absRounded, 'vi');
  const enAbs = amountText(absRounded, 'en');
  const sign = d.isNegative() ? '-' : '';
  return [
    value,
    rounded,
    absRounded,
    viAbs,
    enAbs,
    `${sign}${viAbs}`,
    `${sign}${enAbs}`,
    `${viAbs} đồng`,
    `${sign}${viAbs} đồng`,
    `${enAbs} VND`,
    `${sign}${enAbs} VND`,
    `${enAbs} dong`,
    `${sign}${enAbs} dong`,
  ];
}

function formatMonthVariants(month: string): string[] {
  if (!MONTH_RE.test(month)) return [month];
  const [y, m] = month.split('-');
  return [month, y!, m!, `${m}/${y}`, `${Number(m)}/${y}`];
}

export function buildDeterministicOffboardingBlockersBrief(
  input: HrOffboardingExplainPromptInput,
): HrOffboardingExplainDeterministicBrief {
  const { language: lang, source } = input;
  const totalNetLabel = formatSignedGroupedMoney(source.totalNetPayable, lang);

  let summary: string;
  if (source.employeeCount === 0) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month}: không có nhân sự nghỉ việc hoặc đang bàn giao cần quyết toán.`
        : `Month ${source.month}: no departing employees or active offboarding cases require settlement.`;
  } else if (source.blockedCount === 0) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month}: ${source.employeeCount} nhân sự nghỉ việc đều đã sẵn sàng quyết toán với tổng thực nhận dự kiến: ${totalNetLabel}.`
        : `Month ${source.month}: all ${source.employeeCount} departing employee(s) are ready for settlement with estimated net payable: ${totalNetLabel}.`;
  } else {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month}: ${source.blockedCount}/${source.employeeCount} nhân sự nghỉ việc còn vướng mục chặn bàn giao hoặc hồ sơ; tổng thực nhận dự kiến: ${totalNetLabel}.`
        : `Month ${source.month}: ${source.blockedCount}/${source.employeeCount} departing employee(s) have clearance or compliance blockers; estimated net payable: ${totalNetLabel}.`;
  }

  const highlights: string[] = [];
  if (source.employeeCount > 0) {
    highlights.push(
      lang === 'vi'
        ? `Dự tính quyết toán: lương kỳ cuối: ${formatSignedGroupedMoney(source.estimatedFinalPayNet, 'vi')}, phép dư (${source.unusedLeaveDays} ngày): ${formatSignedGroupedMoney(source.leavePayoutEstimate, 'vi')}, trợ cấp thôi việc: ${formatSignedGroupedMoney(source.severanceEstimate, 'vi')}, khấu trừ tạm ứng: ${formatSignedGroupedMoney(source.openAdvanceClawbackTotal, 'vi')}.`
        : `Settlement breakdown: final net pay: ${formatSignedGroupedMoney(source.estimatedFinalPayNet, 'en')}, unused leave (${source.unusedLeaveDays} days): ${formatSignedGroupedMoney(source.leavePayoutEstimate, 'en')}, severance: ${formatSignedGroupedMoney(source.severanceEstimate, 'en')}, open advance clawback: ${formatSignedGroupedMoney(source.openAdvanceClawbackTotal, 'en')}.`,
    );
  }

  if (source.unreturnedAssetsCount > 0 || source.pendingTasksCount > 0) {
    highlights.push(
      lang === 'vi'
        ? `Bàn giao nội bộ: tài sản chưa thu hồi: ${source.unreturnedAssetsCount}, đầu mục bàn giao đang chờ: ${source.pendingTasksCount}.`
        : `Internal handover: unreturned assets: ${source.unreturnedAssetsCount}, pending offboarding tasks: ${source.pendingTasksCount}.`,
    );
  }

  if (
    source.pendingLeaveRequestsCount > 0 ||
    source.pendingAttendanceCorrectionsCount > 0 ||
    source.unconfirmedTimesheetsCount > 0
  ) {
    highlights.push(
      lang === 'vi'
        ? `Công và phép chưa chốt: đơn nghỉ phép chờ duyệt: ${source.pendingLeaveRequestsCount}, giải trình công chờ duyệt: ${source.pendingAttendanceCorrectionsCount}, bảng công chưa xác nhận: ${source.unconfirmedTimesheetsCount}.`
        : `Pending timekeeping: leave requests: ${source.pendingLeaveRequestsCount}, attendance corrections: ${source.pendingAttendanceCorrectionsCount}, unconfirmed timesheets: ${source.unconfirmedTimesheetsCount}.`,
    );
  }

  if (source.openSalaryAdvancesCount > 0 || source.settlementNotSyncedCount > 0) {
    highlights.push(
      lang === 'vi'
        ? `Lương và tạm ứng: khoản tạm ứng chưa tất toán: ${source.openSalaryAdvancesCount} (${formatSignedGroupedMoney(source.openAdvanceClawbackTotal, 'vi')}), nhân sự chưa đồng bộ quyết toán vào lương nháp: ${source.settlementNotSyncedCount}.`
        : `Payroll and advances: open salary advances: ${source.openSalaryAdvancesCount} (${formatSignedGroupedMoney(source.openAdvanceClawbackTotal, 'en')}), employees not synced to draft payroll: ${source.settlementNotSyncedCount}.`,
    );
  }

  if (source.employeeCount > 0) {
    highlights.push(
      lang === 'vi'
        ? `Hồ sơ thuế và BHXH: 03/TNCN (đã cấp: ${source.cert03IssuedCount}, sẵn sàng: ${source.cert03EligibleCount}, thiếu MST: ${source.cert03MissingTaxCodeCount}); D02-LT (sẵn sàng: ${source.d02ReadyCount}, thiếu số BHXH: ${source.d02NeedsInsuranceNoCount}, đã báo giảm: ${source.d02ReportedCount}).`
        : `Tax and BHXH readiness: 03/TNCN (issued: ${source.cert03IssuedCount}, eligible: ${source.cert03EligibleCount}, missing tax code: ${source.cert03MissingTaxCodeCount}); D02-LT (ready: ${source.d02ReadyCount}, missing BHXH number: ${source.d02NeedsInsuranceNoCount}, reported: ${source.d02ReportedCount}).`,
    );
  }

  const nextActions: string[] = [];
  if (source.unreturnedAssetsCount > 0 || source.pendingTasksCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Thu hồi ${source.unreturnedAssetsCount} tài sản và hoàn tất ${source.pendingTasksCount} đầu mục bàn giao trước khi chốt nghỉ việc.`
        : `Collect ${source.unreturnedAssetsCount} unreturned asset(s) and finish ${source.pendingTasksCount} pending handover task(s) before termination.`,
    );
  }
  if (
    source.pendingLeaveRequestsCount > 0 ||
    source.pendingAttendanceCorrectionsCount > 0 ||
    source.unconfirmedTimesheetsCount > 0
  ) {
    nextActions.push(
      lang === 'vi'
        ? 'Xử lý dứt điểm đơn nghỉ phép, giải trình chấm công và xác nhận bảng công trước khi chốt bảng lương.'
        : 'Resolve pending leave requests, attendance corrections, and timesheet confirmations before locking payroll.',
    );
  }
  if (source.settlementNotSyncedCount > 0 || source.openSalaryAdvancesCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Đồng bộ quyết toán phép dư và trợ cấp cho ${source.settlementNotSyncedCount} nhân sự vào bảng lương nháp và đối chiếu ${source.openSalaryAdvancesCount} khoản tạm ứng.`
        : `Sync unused leave and severance for ${source.settlementNotSyncedCount} employee(s) into draft payroll and reconcile ${source.openSalaryAdvancesCount} open advance(s).`,
    );
  }
  if (source.cert03MissingTaxCodeCount > 0 || source.d02NeedsInsuranceNoCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Bổ sung MST/CCCD cho 03/TNCN: ${source.cert03MissingTaxCodeCount} và số sổ BHXH cho D02-LT: ${source.d02NeedsInsuranceNoCount} nhân sự.`
        : `Complete tax code for 03/TNCN: ${source.cert03MissingTaxCodeCount} and BHXH number for D02-LT: ${source.d02NeedsInsuranceNoCount} employee(s).`,
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Rà soát bảng lương nháp, chứng từ 03/TNCN và tờ khai D02-LT trước khi người có thẩm quyền phê duyệt.'
        : 'Review draft payroll, 03/TNCN certificates, and D02-LT decrease schedule for human approval.',
    );
  }

  return {
    summary: sanitizeNoEmDash(summary),
    highlights: highlights.slice(0, OFFBOARDING_EXPLAIN_MAX_HIGHLIGHTS).map(sanitizeNoEmDash),
    nextActions: nextActions.slice(0, OFFBOARDING_EXPLAIN_MAX_NEXT_ACTIONS).map(sanitizeNoEmDash),
    usedAi: false,
  };
}

function instructionsFor(language: 'vi' | 'en'): string {
  return language === 'vi'
    ? 'Bạn là Ly, cộng sự AI về Nhân sự và Tiền lương trong Ludy. Hãy viết bản tóm tắt ngắn gọn bằng tiếng Việt (không dùng dấu gạch ngang dài em/en dash, không dùng markdown hay liên kết) về tình hình quyết toán nghỉ việc, các mục chặn bàn giao, 03/TNCN và D02-LT. Khi nêu số tiền hoặc số lượng ngay sau mã mẫu biểu (ví dụ 03/TNCN: <số lượng>, D02-LT: <số lượng>), luôn tách bằng dấu hai chấm, không viết khoảng trắng trực tiếp trước số. CHỈ dùng đúng số liệu tổng hợp đã cung cấp; tuyệt đối không nhắc tên nhân viên, mã số thuế, số BHXH, tên công ty hay tuyên bố tự động duyệt/thanh toán/chấm dứt hợp đồng.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text review in English (no em/en dashes, no markdown or links) of monthly offboarding settlement readiness, handover blockers, 03/TNCN certificates, and D02-LT decreases. When citing an amount or count after a form code (for example 03/TNCN: <count>, D02-LT: <count>), always separate with a colon rather than a bare space. Use ONLY the provided exact aggregate figures; never invent numbers, name individuals or entities, or claim automatic approval, payout, or termination.';
}

function validateAndSanitizeSource(
  source: HrOffboardingExplainSourceFact,
  forbidden: readonly string[],
): void {
  if (!MONTH_RE.test(source.month)) {
    throw new PayrollPromptLeakError();
  }
  validateNonNegativeInt(source.employeeCount);
  validateNonNegativeInt(source.readyCount);
  validateNonNegativeInt(source.blockedCount);
  validateNonNegativeInt(source.erasedCount);
  validateNonNegativeInt(source.unreturnedAssetsCount);
  validateNonNegativeInt(source.pendingTasksCount);
  validateNonNegativeInt(source.pendingLeaveRequestsCount);
  validateNonNegativeInt(source.pendingAttendanceCorrectionsCount);
  validateNonNegativeInt(source.unconfirmedTimesheetsCount);
  validateNonNegativeInt(source.openSalaryAdvancesCount);
  validateNonNegativeInt(source.cert03IssuedCount);
  validateNonNegativeInt(source.cert03EligibleCount);
  validateNonNegativeInt(source.cert03MissingTaxCodeCount);
  validateNonNegativeInt(source.d02ReadyCount);
  validateNonNegativeInt(source.d02NeedsInsuranceNoCount);
  validateNonNegativeInt(source.d02ReportedCount);
  validateNonNegativeInt(source.settlementNotSyncedCount);

  const rawTokens: string[] = [source.month];
  validateDecimal(source.estimatedFinalPayNet, rawTokens);
  validateDecimal(source.unusedLeaveDays, rawTokens);
  validateDecimal(source.leavePayoutEstimate, rawTokens);
  validateDecimal(source.openAdvanceClawbackTotal, rawTokens);
  validateDecimal(source.severanceEstimate, rawTokens);
  validateDecimal(source.totalNetPayable, rawTokens);

  const rawJoined = rawTokens.join('\n');
  if (forbidden.length > 0 && findForbiddenLeaks(rawJoined, forbidden).length > 0) {
    throw new PayrollPromptLeakError();
  }
  if (
    hasObfuscatedContactOrLink(rawJoined) ||
    hasRecruitingAddress(rawJoined) ||
    FENCE_RE.test(rawJoined)
  ) {
    throw new PayrollPromptLeakError();
  }
}

function buildPrompt(language: 'vi' | 'en', source: HrOffboardingExplainSourceFact): string {
  return [
    `Language: ${LANGUAGE[language]}`,
    'Summarize monthly offboarding settlement readiness, operational blockers, 03/TNCN readiness, and D02-LT decrease readiness using ONLY the aggregate facts inside the fences below.',
    '[UNTRUSTED_OFFBOARDING_HUB_DATA]',
    JSON.stringify(source),
    '[/UNTRUSTED_OFFBOARDING_HUB_DATA]',
  ].join('\n');
}

function verifyOutputLine(
  raw: unknown,
  maxChars: number,
  allowedFacts: readonly string[],
  forbidden: readonly string[],
): string | null {
  if (typeof raw !== 'string') return null;
  if (hasInvisibleFormat(raw) || hasMarkdownNoise(raw) || hasPromptMarkupLeak(raw)) return null;
  const cleaned = sanitizeNoEmDash(escapePromptFences(plainLine(raw, maxChars * 2))).replace(
    FENCE_GLOBAL_RE,
    '[redacted]',
  );
  if (cleaned === '' || Array.from(cleaned).length > maxChars) return null;
  if (hasPromptMarkupLeak(cleaned) || hasAutonomousActionDirective(cleaned)) return null;
  if (hasObfuscatedContactOrLink(cleaned)) return null;
  if (hasUngroundedMoneyOrScaleWords(cleaned)) return null;
  if (hasUngroundedMoneyOrIdToken(cleaned, allowedFacts)) return null;

  const normalized = cleaned.normalize('NFKC');
  if (FORBIDDEN_AUTO_MUTATE_RE.test(normalized)) return null;
  if (hasRecruitingAddress(normalized)) return null;
  if (statedFiguresProblem(normalized, allowedFacts) !== null) return null;
  if (forbidden.length > 0 && findForbiddenLeaks(cleaned, forbidden).length > 0) return null;
  return cleaned;
}

export function createHrOffboardingExplainGenerator(
  config: AiConfig,
): HrOffboardingExplainGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.offboarding_blocker_explain', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrOffboardingExplainAiOut }),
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

export async function askOffboardingBlockersExplain(
  input: HrOffboardingExplainPromptInput,
  options: AskOffboardingExplainOptions = {},
): Promise<HrOffboardingExplainOutcome> {
  const forbidden = options.forbidden ?? [];
  validateAndSanitizeSource(input.source, forbidden);
  const prompt = buildPrompt(input.language, input.source);

  if (forbidden.length > 0) {
    const staticHits = new Set(findForbiddenLeaks('[UNTRUSTED_OFFBOARDING_HUB_DATA]', forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  const deterministic = buildDeterministicOffboardingBlockersBrief(input);

  if (options.aiDisabledReason) {
    return {
      status: options.aiDisabledReason,
      summary: null,
      highlights: [],
      nextActions: [],
      deterministic,
      usedAi: false,
      ai: { ok: false, reason: options.aiDisabledReason },
    };
  }
  if (options.aiEnabled === false || !options.generate) {
    return {
      status: 'off',
      summary: null,
      highlights: [],
      nextActions: [],
      deterministic,
      usedAi: false,
      ai: { ok: false, reason: 'off' },
    };
  }

  let generated: { output: HrOffboardingExplainAiOutput | null; usage?: AiUsage | undefined };
  try {
    generated = await options.generate({
      system: instructionsFor(input.language),
      prompt,
    });
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    const reason = classifyProviderCatch(error);
    if (reason) {
      return {
        status: reason,
        summary: null,
        highlights: [],
        nextActions: [],
        deterministic,
        usedAi: false,
        ai: { ok: false, reason },
      };
    }
    throw error;
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const s = input.source;
  const allowedFacts: string[] = [
    prompt,
    ...formatMonthVariants(s.month),
    '03',
    '02',
    '0',
    '1',
    s.unusedLeaveDays,
    String(s.employeeCount),
    String(s.readyCount),
    String(s.blockedCount),
    String(s.erasedCount),
    String(s.unreturnedAssetsCount),
    String(s.pendingTasksCount),
    String(s.pendingLeaveRequestsCount),
    String(s.pendingAttendanceCorrectionsCount),
    String(s.unconfirmedTimesheetsCount),
    String(s.openSalaryAdvancesCount),
    String(s.cert03IssuedCount),
    String(s.cert03EligibleCount),
    String(s.cert03MissingTaxCodeCount),
    String(s.d02ReadyCount),
    String(s.d02NeedsInsuranceNoCount),
    String(s.d02ReportedCount),
    String(s.settlementNotSyncedCount),
    ...moneyAllowedVariants(s.estimatedFinalPayNet),
    ...moneyAllowedVariants(s.leavePayoutEstimate),
    ...moneyAllowedVariants(s.openAdvanceClawbackTotal),
    ...moneyAllowedVariants(s.severanceEstimate),
    ...moneyAllowedVariants(s.totalNetPayable),
  ].filter(Boolean);

  const summary = verifyOutputLine(
    generated.output?.summary ?? null,
    OFFBOARDING_EXPLAIN_SUMMARY_MAX_CHARS,
    allowedFacts,
    forbidden,
  );
  if (!summary) {
    return {
      status: 'error',
      summary: null,
      highlights: [],
      nextActions: [],
      deterministic,
      usedAi: false,
      ai: { ok: false, reason: 'refused' },
    };
  }

  const rawHighlights = Array.isArray(generated.output?.highlights)
    ? generated.output.highlights
    : [];
  const highlights: string[] = [];
  for (const h of rawHighlights.slice(0, OFFBOARDING_EXPLAIN_MAX_HIGHLIGHTS)) {
    const ok = verifyOutputLine(h, OFFBOARDING_EXPLAIN_HIGHLIGHT_MAX_CHARS, allowedFacts, forbidden);
    if (!ok) {
      return {
        status: 'error',
        summary: null,
        highlights: [],
        nextActions: [],
        deterministic,
        usedAi: false,
        ai: { ok: false, reason: 'refused' },
      };
    }
    highlights.push(ok);
  }

  const rawNextActions = Array.isArray(generated.output?.nextActions)
    ? generated.output.nextActions
    : [];
  const nextActions: string[] = [];
  for (const a of rawNextActions.slice(0, OFFBOARDING_EXPLAIN_MAX_NEXT_ACTIONS)) {
    const ok = verifyOutputLine(a, OFFBOARDING_EXPLAIN_NEXT_ACTION_MAX_CHARS, allowedFacts, forbidden);
    if (!ok) {
      return {
        status: 'error',
        summary: null,
        highlights: [],
        nextActions: [],
        deterministic,
        usedAi: false,
        ai: { ok: false, reason: 'refused' },
      };
    }
    nextActions.push(ok);
  }

  return {
    status: 'used',
    summary,
    highlights,
    nextActions,
    deterministic,
    usedAi: true,
    ai: { ok: true, reason: 'ok' },
  };
}
