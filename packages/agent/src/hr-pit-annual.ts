// SPDX-License-Identifier: AGPL-3.0-only
// Stage 25 S25-1 (#8575): Ly's zero-PII annual PIT-to-GL 3335 settlement audit (`hr.payroll_pit_annual_explain`).
// Strictly reads annual & monthly aggregate PIT totals (05-1 + 05-2 vs GL 3335) and checklist readiness counts
// (08/UQ, 03/TNCN): ZERO employee/contractor names, CCCD, tax codes, certificate refs, or entity names enter the prompt.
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

export const PIT_ANNUAL_SUMMARY_MAX_CHARS = 800;
export const PIT_ANNUAL_HIGHLIGHT_MAX_CHARS = 240;
export const PIT_ANNUAL_MAX_HIGHLIGHTS = 6;
export const PIT_ANNUAL_NEXT_ACTION_MAX_CHARS = 220;
export const PIT_ANNUAL_MAX_NEXT_ACTIONS = 4;

export type HrPayrollPitAnnualAiStatus = 'used' | 'off' | 'over_budget' | 'error';
export type HrPayrollPitAnnualAiReason = 'ok' | 'off' | 'over_budget' | 'error' | 'refused';
export type HrPitAnnualPromptStatus = 'matched' | 'partial_payment' | 'mismatch' | 'unposted' | 'not_due';

export interface HrPayrollPitAnnualMonthFact {
  month: string;
  frozenRunCount: number;
  employeePit: string;
  contractorPit: string;
  expectedPit: string;
  gl3335Credit: string;
  gl3335Debit: string;
  delta: string;
  status: HrPitAnnualPromptStatus;
}

export interface HrPayrollPitAnnualSourceFact {
  taxYear: number;
  glAvailable: boolean;
  employeePitTotal: string;
  contractorPitTotal: string;
  expectedTotalPit: string;
  gl3335OpeningCredit: string;
  gl3335AnnualCredit: string;
  gl3335AnnualDebit: string;
  gl3335ClosingCredit: string;
  annualDelta: string;
  unpaidRemaining: string;
  status: HrPitAnnualPromptStatus;
  months: readonly HrPayrollPitAnnualMonthFact[];
  checklist: {
    total: number;
    eligible: number;
    authorized: number;
    pendingAuth: number;
    declined: number;
    missing03Tncn: number;
    erasedCount: number;
  };
}

export interface HrPayrollPitAnnualExplainPromptInput {
  language: 'vi' | 'en';
  source: HrPayrollPitAnnualSourceFact;
}

export interface HrPayrollPitAnnualDeterministicBrief {
  summary: string;
  highlights: string[];
  nextActions: string[];
  usedAi: false;
}

export interface HrPayrollPitAnnualExplainOutcome {
  status: HrPayrollPitAnnualAiStatus;
  summary: string | null;
  highlights: string[];
  nextActions: string[];
  deterministic: HrPayrollPitAnnualDeterministicBrief;
  usedAi: boolean;
  ai: {
    ok: boolean;
    reason: HrPayrollPitAnnualAiReason;
  };
}

export const zHrPayrollPitAnnualAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 plain factual sentences summarizing annual PIT-to-GL 3335 reconciliation (05-1 + 05-2) and 08/UQ + 03/TNCN readiness (max ${PIT_ANNUAL_SUMMARY_MAX_CHARS} chars). Use ONLY provided exact numbers. Zero employee names, zero legal entity names, zero UUIDs.`,
    ),
  highlights: z
    .array(z.string().max(PIT_ANNUAL_HIGHLIGHT_MAX_CHARS))
    .max(PIT_ANNUAL_MAX_HIGHLIGHTS)
    .describe(
      'Up to 6 short plain-text findings covering mismatched/unposted months, unpaid GL 3335 balance, and pending 08/UQ or missing 03/TNCN counts.',
    ),
  nextActions: z
    .array(z.string().max(PIT_ANNUAL_NEXT_ACTION_MAX_CHARS))
    .max(PIT_ANNUAL_MAX_NEXT_ACTIONS)
    .describe(
      'Up to 4 short human-only review actions (post unposted payroll/contractor PIT, resolve month variance, remit remaining 3335 tax, collect 08/UQ or issue 03/TNCN). Never claim automatic posting, payment, or tax filing.',
    ),
});
export type HrPayrollPitAnnualAiOutput = z.infer<typeof zHrPayrollPitAnnualAiOut>;

export type HrPayrollPitAnnualGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrPayrollPitAnnualAiOutput | null; usage?: AiUsage }>;

export interface AskPayrollPitAnnualOptions {
  aiEnabled?: boolean;
  generate?: HrPayrollPitAnnualGenerator | null;
  aiDisabledReason?: Exclude<HrPayrollPitAnnualAiStatus, 'used'>;
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const FENCE_RE = /\[\/?\s{0,4}UNTRUSTED_PIT_ANNUAL_DATA\s{0,4}\]/iu;
const FENCE_GLOBAL_RE = /\[\/?\s{0,4}UNTRUSTED_PIT_ANNUAL_DATA\s{0,4}\]/giu;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const DECIMAL_RE = /^-?\d{1,15}(?:\.\d{1,4})?$/u;

const ALLOWED_STATUSES = new Set<string>([
  'matched',
  'partial_payment',
  'mismatch',
  'unposted',
  'not_due',
]);

const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?approv(?:e|ed|ing)|auto-?pay(?:ing)?|auto-?paid|auto-?post(?:ed|ing)?|auto-?fil(?:e|ed|ing)|auto-?submit(?:ted|ting)?|automatically\s+(?:approved|paid|posted|filed|submitted)|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|thanh\s{1,4}toán|hạch\s{1,4}toán|nộp\s{1,4}thuế|nộp\s{1,4}tờ\s{1,4}khai|ký\s{1,4}nộp)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|hạch\s{1,4}toán|nộp))(?![\p{L}\p{N}])/iu;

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

function classifyProviderCatch(error: unknown): Exclude<HrPayrollPitAnnualAiStatus, 'used'> | null {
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

function formatGroupedMoney(value: string, lang: 'vi' | 'en'): string {
  const d = dec(value);
  const unit = lang === 'vi' ? 'đồng' : 'VND';
  return `${amountText(d.toDecimalPlaces(0).toFixed(), lang)} ${unit}`;
}

function formatSignedGroupedMoney(value: string, lang: 'vi' | 'en'): string {
  const d = dec(value);
  const unit = lang === 'vi' ? 'đồng' : 'VND';
  if (d.isZero()) return `0 ${unit}`;
  const absText = amountText(d.abs().toDecimalPlaces(0).toFixed(), lang);
  return d.isNegative() ? `-${absText} ${unit}` : `+${absText} ${unit}`;
}

function moneyAllowedVariants(value: string): string[] {
  const d = dec(value);
  const rounded = d.toDecimalPlaces(0).toFixed();
  const absRounded = d.abs().toDecimalPlaces(0).toFixed();
  const viAbs = amountText(absRounded, 'vi');
  const enAbs = amountText(absRounded, 'en');
  const sign = d.isNegative() ? '-' : d.isPositive() && !d.isZero() ? '+' : '';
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

function statusLabel(status: HrPitAnnualPromptStatus, lang: 'vi' | 'en'): string {
  if (lang === 'en') {
    if (status === 'matched') return 'matched';
    if (status === 'unposted') return 'unposted in GL';
    if (status === 'partial_payment') return 'posted, tax unpaid';
    if (status === 'mismatch') return 'mismatch';
    return 'not due';
  }
  if (status === 'matched') return 'đã khớp và nộp đủ';
  if (status === 'unposted') return 'chưa ghi sổ';
  if (status === 'partial_payment') return 'đã ghi sổ, còn phải nộp';
  if (status === 'mismatch') return 'lệch số liệu';
  return 'không phát sinh';
}

export function buildDeterministicPitAnnualBrief(
  input: HrPayrollPitAnnualExplainPromptInput,
): HrPayrollPitAnnualDeterministicBrief {
  const { language: lang, source } = input;
  const mismatchMonths = source.months.filter((m) => m.status === 'mismatch');
  const unpostedMonths = source.months.filter((m) => m.status === 'unposted');
  const partialMonths = source.months.filter((m) => m.status === 'partial_payment');
  const { checklist } = source;

  let summary: string;
  if (source.status === 'not_due') {
    summary =
      lang === 'vi'
        ? `Năm ${source.taxYear}: chưa phát sinh thuế TNCN từ bảng lương (05-1) hay chi trả CTV (05-2), phát sinh TK 3335 bằng 0 đồng.`
        : `Tax year ${source.taxYear}: no employee (05-1) or contractor (05-2) PIT accrued, and GL account 3335 activity is 0 VND.`;
  } else if (source.status === 'matched') {
    summary =
      lang === 'vi'
        ? `Năm ${source.taxYear}: tổng thuế TNCN dự kiến ${formatGroupedMoney(source.expectedTotalPit, 'vi')} (05-1: ${formatGroupedMoney(source.employeePitTotal, 'vi')}, 05-2: ${formatGroupedMoney(source.contractorPitTotal, 'vi')}) đã khớp TK 3335 và nộp đủ với số còn phải nộp 0 đồng.`
        : `Tax year ${source.taxYear}: total expected PIT of ${formatGroupedMoney(source.expectedTotalPit, 'en')} (05-1: ${formatGroupedMoney(source.employeePitTotal, 'en')}, 05-2: ${formatGroupedMoney(source.contractorPitTotal, 'en')}) matches GL 3335 with 0 VND remaining unpaid.`;
  } else {
    summary =
      lang === 'vi'
        ? `Năm ${source.taxYear} (${statusLabel(source.status, 'vi')}): tổng thuế TNCN dự kiến ${formatGroupedMoney(source.expectedTotalPit, 'vi')} (05-1: ${formatGroupedMoney(source.employeePitTotal, 'vi')}, 05-2: ${formatGroupedMoney(source.contractorPitTotal, 'vi')}), TK 3335 ghi Có ${formatGroupedMoney(source.gl3335AnnualCredit, 'vi')} (chênh lệch ${formatSignedGroupedMoney(source.annualDelta, 'vi')}), còn phải nộp ${formatGroupedMoney(source.unpaidRemaining, 'vi')}.`
        : `Tax year ${source.taxYear} (${statusLabel(source.status, 'en')}): expected PIT ${formatGroupedMoney(source.expectedTotalPit, 'en')} (05-1: ${formatGroupedMoney(source.employeePitTotal, 'en')}, 05-2: ${formatGroupedMoney(source.contractorPitTotal, 'en')}), GL 3335 credit ${formatGroupedMoney(source.gl3335AnnualCredit, 'en')} (delta ${formatSignedGroupedMoney(source.annualDelta, 'en')}), unpaid remaining ${formatGroupedMoney(source.unpaidRemaining, 'en')}.`;
  }

  const highlights: string[] = [];
  for (const m of [...mismatchMonths, ...unpostedMonths, ...partialMonths]) {
    if (highlights.length >= PIT_ANNUAL_MAX_HIGHLIGHTS - 2) break;
    highlights.push(
      lang === 'vi'
        ? `Tháng ${m.month} (${statusLabel(m.status, 'vi')}): dự kiến ${formatGroupedMoney(m.expectedPit, 'vi')}, TK 3335 Có ${formatGroupedMoney(m.gl3335Credit, 'vi')}, chênh lệch ${formatSignedGroupedMoney(m.delta, 'vi')}.`
        : `Month ${m.month} (${statusLabel(m.status, 'en')}): expected ${formatGroupedMoney(m.expectedPit, 'en')}, GL 3335 credit ${formatGroupedMoney(m.gl3335Credit, 'en')}, delta ${formatSignedGroupedMoney(m.delta, 'en')}.`,
    );
  }

  if (checklist.total > 0) {
    highlights.push(
      lang === 'vi'
        ? `Hồ sơ quyết toán năm ${source.taxYear}: ${checklist.authorized}/${checklist.total} đã ủy quyền 08/UQ, ${checklist.pendingAuth} chờ ủy quyền, ${checklist.declined} từ chối, ${checklist.missing03Tncn} thiếu chứng từ 03/TNCN.`
        : `Year ${source.taxYear} finalization checklist: ${checklist.authorized}/${checklist.total} authorized 08/UQ, ${checklist.pendingAuth} pending authorization, ${checklist.declined} declined, ${checklist.missing03Tncn} missing 03/TNCN.`,
    );
  }

  if (!source.glAvailable) {
    highlights.push(
      lang === 'vi'
        ? 'Phân hệ Tài chính đang tắt hoặc kỳ quá lớn nên chưa đọc đủ số liệu TK 3335 từ sổ cái.'
        : 'Finance ledger is unavailable or period exceeded limit, so GL 3335 figures are incomplete.',
    );
  }

  const nextActions: string[] = [];
  if (unpostedMonths.length > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Lập và duyệt đề xuất hạch toán bảng lương hoặc chi trả CTV cho ${unpostedMonths.length} tháng chưa ghi sổ TK 3335.`
        : `Prepare and approve GL posting proposals for ${unpostedMonths.length} unposted month(s) on account 3335.`,
    );
  }
  if (mismatchMonths.length > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Đối chiếu chứng từ khấu trừ thuế thủ công hoặc bút toán điều chỉnh tại ${mismatchMonths.length} tháng đang lệch TK 3335.`
        : `Inspect manual GL entries or adjustments in ${mismatchMonths.length} mismatched month(s) on account 3335.`,
    );
  }
  if (dec(source.unpaidRemaining).isPositive()) {
    nextActions.push(
      lang === 'vi'
        ? `Lập chứng từ nộp thuế TNCN cho số còn phải nộp ${formatGroupedMoney(source.unpaidRemaining, 'vi')} trước hạn quyết toán.`
        : `Prepare tax remittance voucher for remaining ${formatGroupedMoney(source.unpaidRemaining, 'en')} unpaid PIT before filing deadline.`,
    );
  }
  if (checklist.pendingAuth > 0 || checklist.missing03Tncn > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Hoàn tất ${checklist.pendingAuth} hồ sơ chờ ủy quyền 08/UQ và cấp ${checklist.missing03Tncn} chứng từ 03/TNCN còn thiếu.`
        : `Complete ${checklist.pendingAuth} pending 08/UQ authorization(s) and issue ${checklist.missing03Tncn} missing 03/TNCN certificate(s).`,
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Lưu kết quả đối chiếu làm căn cứ kiểm tra trước khi lập tờ khai quyết toán 05/QTT-TNCN trên HTKK.'
        : 'Keep this reconciliation result as workpaper verification before preparing 05/QTT-TNCN externally.',
    );
  }

  return {
    summary: sanitizeNoEmDash(summary),
    highlights: highlights.slice(0, PIT_ANNUAL_MAX_HIGHLIGHTS).map(sanitizeNoEmDash),
    nextActions: nextActions.slice(0, PIT_ANNUAL_MAX_NEXT_ACTIONS).map(sanitizeNoEmDash),
    usedAi: false,
  };
}

function instructionsFor(language: 'vi' | 'en'): string {
  return language === 'vi'
    ? 'Bạn là Ly, cộng sự AI về Nhân sự và Tiền lương trong Ludy. Hãy viết bản rà soát ngắn gọn bằng tiếng Việt (không dùng dấu gạch ngang dài em/en dash, không dùng markdown hay liên kết) về đối chiếu quyết toán thuế TNCN năm (05-1 + 05-2) với TK 3335 và mức độ sẵn sàng 08/UQ, 03/TNCN. Khi nêu số tiền ngay sau mã mẫu biểu, luôn tách bằng dấu hai chấm (ví dụ 05-1: <số tiền>, 05-2: <số tiền>), không viết khoảng trắng trực tiếp trước số tiền. CHỈ dùng đúng số liệu tổng hợp đã cung cấp; tuyệt đối không nhắc tên nhân viên, tên CTV, tên công ty hay tự động duyệt/hạch toán/nộp thuế.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text review in English (no em/en dashes, no markdown or links) of annual PIT-to-GL 3335 reconciliation (05-1 + 05-2) and 08/UQ + 03/TNCN readiness. When citing an amount after a form code, always separate with a colon (for example 05-1: <amount>, 05-2: <amount>) rather than a bare space. Use ONLY the provided exact aggregate figures; never invent numbers, name individuals or entities, or claim automatic approval, posting, or filing.';
}

function validateAndSanitizeSource(
  source: HrPayrollPitAnnualSourceFact,
  forbidden: readonly string[],
): HrPayrollPitAnnualMonthFact[] {
  if (!Number.isInteger(source.taxYear) || source.taxYear < 2020 || source.taxYear > 2099) {
    throw new PayrollPromptLeakError();
  }
  if (!ALLOWED_STATUSES.has(source.status)) {
    throw new PayrollPromptLeakError();
  }
  if (source.months.length > 12) {
    throw new PayrollPromptLeakError();
  }

  const rawTokens: string[] = [String(source.taxYear), source.status];
  validateDecimal(source.employeePitTotal, rawTokens);
  validateDecimal(source.contractorPitTotal, rawTokens);
  validateDecimal(source.expectedTotalPit, rawTokens);
  validateDecimal(source.gl3335OpeningCredit, rawTokens);
  validateDecimal(source.gl3335AnnualCredit, rawTokens);
  validateDecimal(source.gl3335AnnualDebit, rawTokens);
  validateDecimal(source.gl3335ClosingCredit, rawTokens);
  validateDecimal(source.annualDelta, rawTokens);
  validateDecimal(source.unpaidRemaining, rawTokens);

  validateNonNegativeInt(source.checklist.total);
  validateNonNegativeInt(source.checklist.eligible);
  validateNonNegativeInt(source.checklist.authorized);
  validateNonNegativeInt(source.checklist.pendingAuth);
  validateNonNegativeInt(source.checklist.declined);
  validateNonNegativeInt(source.checklist.missing03Tncn);
  validateNonNegativeInt(source.checklist.erasedCount);

  const sanitizedMonths: HrPayrollPitAnnualMonthFact[] = [];
  for (const m of source.months) {
    if (!MONTH_RE.test(m.month)) throw new PayrollPromptLeakError();
    if (!ALLOWED_STATUSES.has(m.status)) throw new PayrollPromptLeakError();
    validateNonNegativeInt(m.frozenRunCount);
    rawTokens.push(m.month, m.status);
    sanitizedMonths.push({
      month: m.month,
      frozenRunCount: m.frozenRunCount,
      employeePit: validateDecimal(m.employeePit, rawTokens),
      contractorPit: validateDecimal(m.contractorPit, rawTokens),
      expectedPit: validateDecimal(m.expectedPit, rawTokens),
      gl3335Credit: validateDecimal(m.gl3335Credit, rawTokens),
      gl3335Debit: validateDecimal(m.gl3335Debit, rawTokens),
      delta: validateDecimal(m.delta, rawTokens),
      status: m.status,
    });
  }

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

  return sanitizedMonths;
}

function buildPrompt(
  language: 'vi' | 'en',
  source: HrPayrollPitAnnualSourceFact,
  months: readonly HrPayrollPitAnnualMonthFact[],
): string {
  const payload = {
    taxYear: source.taxYear,
    glAvailable: source.glAvailable,
    employeePitTotal: source.employeePitTotal,
    contractorPitTotal: source.contractorPitTotal,
    expectedTotalPit: source.expectedTotalPit,
    gl3335OpeningCredit: source.gl3335OpeningCredit,
    gl3335AnnualCredit: source.gl3335AnnualCredit,
    gl3335AnnualDebit: source.gl3335AnnualDebit,
    gl3335ClosingCredit: source.gl3335ClosingCredit,
    annualDelta: source.annualDelta,
    unpaidRemaining: source.unpaidRemaining,
    status: source.status,
    months,
    checklist: source.checklist,
  };
  return [
    `Language: ${LANGUAGE[language]}`,
    'Audit annual PIT-to-GL 3335 reconciliation and finalization readiness using ONLY the aggregate facts inside the fences below.',
    '[UNTRUSTED_PIT_ANNUAL_DATA]',
    JSON.stringify(payload),
    '[/UNTRUSTED_PIT_ANNUAL_DATA]',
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

export function createHrPayrollPitAnnualGenerator(
  config: AiConfig,
): HrPayrollPitAnnualGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.payroll_pit_annual_explain', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrPayrollPitAnnualAiOut }),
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

export async function askPayrollPitAnnualExplain(
  input: HrPayrollPitAnnualExplainPromptInput,
  options: AskPayrollPitAnnualOptions = {},
): Promise<HrPayrollPitAnnualExplainOutcome> {
  const forbidden = options.forbidden ?? [];
  const months = validateAndSanitizeSource(input.source, forbidden);
  const prompt = buildPrompt(input.language, input.source, months);

  if (forbidden.length > 0) {
    const skeleton = buildPrompt(
      input.language,
      { ...input.source, months: [] },
      [],
    );
    const staticHits = new Set(findForbiddenLeaks(skeleton, forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  const deterministic = buildDeterministicPitAnnualBrief(input);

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

  let generated: { output: HrPayrollPitAnnualAiOutput | null; usage?: AiUsage };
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
  const c = s.checklist;
  const allowedFacts: string[] = [
    prompt,
    String(s.taxYear),
    '3335',
    '05',
    '05-1',
    '05-2',
    '08',
    '03',
    '0',
    '1',
    String(c.total),
    String(c.eligible),
    String(c.authorized),
    String(c.pendingAuth),
    String(c.declined),
    String(c.missing03Tncn),
    String(c.erasedCount),
    ...moneyAllowedVariants(s.employeePitTotal),
    ...moneyAllowedVariants(s.contractorPitTotal),
    ...moneyAllowedVariants(s.expectedTotalPit),
    ...moneyAllowedVariants(s.gl3335OpeningCredit),
    ...moneyAllowedVariants(s.gl3335AnnualCredit),
    ...moneyAllowedVariants(s.gl3335AnnualDebit),
    ...moneyAllowedVariants(s.gl3335ClosingCredit),
    ...moneyAllowedVariants(s.annualDelta),
    ...moneyAllowedVariants(s.unpaidRemaining),
    ...months.flatMap((m) => [
      ...formatMonthVariants(m.month),
      String(m.frozenRunCount),
      ...moneyAllowedVariants(m.employeePit),
      ...moneyAllowedVariants(m.contractorPit),
      ...moneyAllowedVariants(m.expectedPit),
      ...moneyAllowedVariants(m.gl3335Credit),
      ...moneyAllowedVariants(m.gl3335Debit),
      ...moneyAllowedVariants(m.delta),
    ]),
  ].filter(Boolean);

  const summary = verifyOutputLine(
    generated.output?.summary ?? null,
    PIT_ANNUAL_SUMMARY_MAX_CHARS,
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

  const rawHighlights = Array.isArray(generated.output?.highlights) ? generated.output.highlights : [];
  const highlights: string[] = [];
  for (const h of rawHighlights.slice(0, PIT_ANNUAL_MAX_HIGHLIGHTS)) {
    const ok = verifyOutputLine(h, PIT_ANNUAL_HIGHLIGHT_MAX_CHARS, allowedFacts, forbidden);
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

  const rawNextActions = Array.isArray(generated.output?.nextActions) ? generated.output.nextActions : [];
  const nextActions: string[] = [];
  for (const a of rawNextActions.slice(0, PIT_ANNUAL_MAX_NEXT_ACTIONS)) {
    const ok = verifyOutputLine(a, PIT_ANNUAL_NEXT_ACTION_MAX_CHARS, allowedFacts, forbidden);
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
