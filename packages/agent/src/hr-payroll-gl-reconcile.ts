// SPDX-License-Identifier: AGPL-3.0-only
// Stage 24 S24-1 (#8527): Ly's zero-PII payroll-to-GL reconciliation variance explainer (`hr.payroll_gl_reconcile_explain`).
// Strictly reads account-level decimal totals & status counts (334, 3383, 3384, 3385/3386, 3382, 3335, 141, and
// 05/KK-TNCN <-> 3335 PIT tie-out): ZERO employee names, codes, CCCD, tax codes, bank accounts, or legal entity names
// ever enter the prompt. Enforces PayrollPromptLeakError + findForbiddenLeaks before any model call and provides
// 100% deterministic AI-off / budget-exhausted fallback in Vietnamese and English with zero em/en dashes.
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

export const PAYROLL_GL_RECONCILE_SUMMARY_MAX_CHARS = 800;
export const PAYROLL_GL_RECONCILE_HIGHLIGHT_MAX_CHARS = 240;
export const PAYROLL_GL_RECONCILE_MAX_HIGHLIGHTS = 6;
export const PAYROLL_GL_RECONCILE_NEXT_ACTION_MAX_CHARS = 220;
export const PAYROLL_GL_RECONCILE_MAX_NEXT_ACTIONS = 4;

export type HrPayrollGlReconcileAiStatus = 'used' | 'off' | 'over_budget' | 'error';
export type HrPayrollGlReconcileAiReason = 'ok' | 'off' | 'over_budget' | 'error' | 'refused';

export interface HrPayrollGlReconcileAccountFact {
  accountCode: string;
  kind:
    | 'wages'
    | 'social_insurance'
    | 'health_insurance'
    | 'unemployment_insurance'
    | 'union_fee'
    | 'pit'
    | 'advance_recovery';
  expectedAccrued: string;
  glPeriodCredit: string;
  glPeriodDebit: string;
  accrualDelta: string;
  unpaidRemaining: string;
  status: 'matched' | 'unposted' | 'partial_payment' | 'mismatch' | 'not_due';
}

export interface HrPayrollGlReconcileSourceFact {
  month: string;
  quarter: string;
  regime: 'tt133' | 'tt99';
  mapStatus: 'commentary' | 'confirmed';
  glAvailable: boolean;
  frozenRunCount: number;
  hasAdjustments: boolean;
  incompleteBreakdownLines: number;
  proposals: {
    pendingPostingCount: number;
    approvedPostingCount: number;
    pendingPaymentCount: number;
    approvedPaymentCount: number;
  };
  totals: {
    expectedAccrued: string;
    glPeriodCredit: string;
    glPeriodDebit: string;
    accrualDelta: string;
    unpaidRemaining: string;
    expectedExpenseDebit: string;
    glExpenseDebit: string;
    expenseDelta: string;
  };
  accounts: readonly HrPayrollGlReconcileAccountFact[];
  pitTieOut: {
    quarter: string;
    monthExpectedPit: string;
    monthGl3335Credit: string;
    monthDelta: string;
    quarterExpectedPit: string;
    quarterGl3335Credit: string;
    quarterGl3335Debit: string;
    quarterDelta: string;
    status: 'matched' | 'unposted' | 'mismatch' | 'not_due';
  };
}

export interface HrPayrollGlReconcileExplainPromptInput {
  language: 'vi' | 'en';
  source: HrPayrollGlReconcileSourceFact;
}

export interface HrPayrollGlReconcileDeterministicBrief {
  summary: string;
  highlights: string[];
  nextActions: string[];
  usedAi: false;
}

export interface HrPayrollGlReconcileExplainOutcome {
  status: HrPayrollGlReconcileAiStatus;
  summary: string | null;
  highlights: string[];
  nextActions: string[];
  deterministic: HrPayrollGlReconcileDeterministicBrief;
  usedAi: boolean;
  ai: {
    ok: boolean;
    reason: HrPayrollGlReconcileAiReason;
  };
}

export const zHrPayrollGlReconcileAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 plain factual sentences summarizing payroll-to-GL reconciliation (max ${PAYROLL_GL_RECONCILE_SUMMARY_MAX_CHARS} chars). Reference only provided account codes (334, 3383, 3384, 3385, 3386, 3382, 3335, 141) and exact numbers. Zero employee names, zero legal entity names, zero UUIDs.`,
    ),
  highlights: z
    .array(z.string().max(PAYROLL_GL_RECONCILE_HIGHLIGHT_MAX_CHARS))
    .max(PAYROLL_GL_RECONCILE_MAX_HIGHLIGHTS)
    .describe(
      'Up to 6 short plain-text findings covering unposted/mismatch/partial_payment accounts, pending Inbox proposals, and 05/KK-TNCN <-> 3335 PIT tie-out.',
    ),
  nextActions: z
    .array(z.string().max(PAYROLL_GL_RECONCILE_NEXT_ACTION_MAX_CHARS))
    .max(PAYROLL_GL_RECONCILE_MAX_NEXT_ACTIONS)
    .describe(
      'Up to 4 short human-only review actions (prepare posting, approve Inbox proposal, record payment voucher, verify manual GL entry, or confirm #2535 account map). Never claim automatic posting or approval.',
    ),
});
export type HrPayrollGlReconcileAiOutput = z.infer<typeof zHrPayrollGlReconcileAiOut>;

export type HrPayrollGlReconcileGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrPayrollGlReconcileAiOutput | null; usage?: AiUsage }>;

export interface AskPayrollGlReconcileOptions {
  aiEnabled?: boolean;
  generate?: HrPayrollGlReconcileGenerator | null;
  aiDisabledReason?: Exclude<HrPayrollGlReconcileAiStatus, 'used'>;
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const FENCE_RE = /\[\/?\s{0,4}UNTRUSTED_PAYROLL_GL_DATA\s{0,4}\]/iu;
const FENCE_GLOBAL_RE = /\[\/?\s{0,4}UNTRUSTED_PAYROLL_GL_DATA\s{0,4}\]/giu;
const MONTH_RE = /^\d{4}-\d{2}$/u;
const QUARTER_RE = /^\d{4}-Q[1-4]$/u;
const DECIMAL_RE = /^-?\d{1,15}(?:\.\d{1,4})?$/u;
const ACCOUNT_CODE_RE = /^\d{3,5}$/u;

const ALLOWED_KINDS = new Set<string>([
  'wages',
  'social_insurance',
  'health_insurance',
  'unemployment_insurance',
  'union_fee',
  'pit',
  'advance_recovery',
]);
const ALLOWED_STATUSES = new Set<string>([
  'matched',
  'unposted',
  'partial_payment',
  'mismatch',
  'not_due',
]);

const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?approv(?:e|ed|ing)|auto-?pay(?:ing)?|auto-?paid|auto-?post(?:ed|ing)?|auto-?transfer(?:red|ring)?|auto-?adjust(?:ed|ing)?|automatically\s+(?:approved|paid|posted|transferred|adjusted|wired)|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|thanh\s{1,4}toán|hạch\s{1,4}toán|chuyển\s{1,4}khoản|chuyển\s{1,4}tiền|điều\s{1,4}chỉnh)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|hạch\s{1,4}toán|chuyển\s{1,4}khoản))(?![\p{L}\p{N}])/iu;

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

function classifyProviderCatch(error: unknown): Exclude<HrPayrollGlReconcileAiStatus, 'used'> | null {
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

function accountStatusLabel(
  status: HrPayrollGlReconcileAccountFact['status'],
  lang: 'vi' | 'en',
): string {
  if (lang === 'en') {
    if (status === 'matched') return 'matched';
    if (status === 'unposted') return 'unposted in GL';
    if (status === 'partial_payment') return 'posted, payment remaining';
    if (status === 'mismatch') return 'mismatch';
    return 'not due';
  }
  if (status === 'matched') return 'đã khớp';
  if (status === 'unposted') return 'chưa ghi sổ';
  if (status === 'partial_payment') return 'đã ghi sổ, còn phải chi';
  if (status === 'mismatch') return 'lệch số liệu';
  return 'không phát sinh';
}

export function buildDeterministicPayrollGlReconcileBrief(
  input: HrPayrollGlReconcileExplainPromptInput,
): HrPayrollGlReconcileDeterministicBrief {
  const { language: lang, source } = input;
  const regimeLabel = source.regime === 'tt99' ? 'TT99' : 'TT133';
  const unposted = source.accounts.filter((a) => a.status === 'unposted');
  const mismatches = source.accounts.filter((a) => a.status === 'mismatch');
  const partialPayments = source.accounts.filter((a) => a.status === 'partial_payment');
  const matched = source.accounts.filter((a) => a.status === 'matched');

  let summary: string;
  if (source.frozenRunCount === 0) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}): chưa có bảng lương đã duyệt hoặc đã khóa để đối chiếu sổ cái. Phát sinh Có trên sổ cái các tài khoản lương là ${formatGroupedMoney(source.totals.glPeriodCredit, 'vi')}.`
        : `Month ${source.month} (${regimeLabel}): no approved or closed payroll run found to reconcile. GL period credits across payroll accounts total ${formatGroupedMoney(source.totals.glPeriodCredit, 'en')}.`;
  } else if (mismatches.length === 0 && unposted.length === 0 && partialPayments.length === 0) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}, ${source.frozenRunCount} bảng lương): toàn bộ ${matched.length} tài khoản phát sinh đã khớp sổ cái với tổng phát sinh ${formatGroupedMoney(source.totals.expectedAccrued, 'vi')}, còn phải chi bằng 0 đồng.`
        : `Month ${source.month} (${regimeLabel}, ${source.frozenRunCount} payroll run(s)): all ${matched.length} active account(s) match the general ledger at ${formatGroupedMoney(source.totals.expectedAccrued, 'en')} with 0 VND unpaid.`;
  } else {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}, ${source.frozenRunCount} bảng lương): dự kiến ghi nhận ${formatGroupedMoney(source.totals.expectedAccrued, 'vi')}, sổ cái đã ghi Có ${formatGroupedMoney(source.totals.glPeriodCredit, 'vi')} (chênh lệch ${formatSignedGroupedMoney(source.totals.accrualDelta, 'vi')}), còn phải chi ${formatGroupedMoney(source.totals.unpaidRemaining, 'vi')}. Có ${unposted.length} tài khoản chưa ghi sổ, ${mismatches.length} tài khoản lệch, ${partialPayments.length} tài khoản còn phải chi.`
        : `Month ${source.month} (${regimeLabel}, ${source.frozenRunCount} payroll run(s)): expected accrual ${formatGroupedMoney(source.totals.expectedAccrued, 'en')}, GL period credit ${formatGroupedMoney(source.totals.glPeriodCredit, 'en')} (delta ${formatSignedGroupedMoney(source.totals.accrualDelta, 'en')}), unpaid remaining ${formatGroupedMoney(source.totals.unpaidRemaining, 'en')}. Counts: ${unposted.length} unposted, ${mismatches.length} mismatch, ${partialPayments.length} payment remaining.`;
  }

  const highlights: string[] = [];
  for (const row of source.accounts) {
    if (row.status === 'not_due' || row.status === 'matched') continue;
    if (highlights.length >= PAYROLL_GL_RECONCILE_MAX_HIGHLIGHTS - 1) break;
    highlights.push(
      lang === 'vi'
        ? `TK ${row.accountCode} (${accountStatusLabel(row.status, 'vi')}): bảng lương ${formatGroupedMoney(row.expectedAccrued, 'vi')}, sổ cái Có ${formatGroupedMoney(row.glPeriodCredit, 'vi')}, lệch ${formatSignedGroupedMoney(row.accrualDelta, 'vi')}, còn phải chi ${formatGroupedMoney(row.unpaidRemaining, 'vi')}.`
        : `Account ${row.accountCode} (${accountStatusLabel(row.status, 'en')}): payroll ${formatGroupedMoney(row.expectedAccrued, 'en')}, GL credit ${formatGroupedMoney(row.glPeriodCredit, 'en')}, delta ${formatSignedGroupedMoney(row.accrualDelta, 'en')}, unpaid ${formatGroupedMoney(row.unpaidRemaining, 'en')}.`,
    );
  }

  if (source.pitTieOut.status !== 'not_due') {
    highlights.push(
      lang === 'vi'
        ? `Đối chiếu 05/KK-TNCN quý ${source.pitTieOut.quarter} với TK 3335: tờ khai dự kiến ${formatGroupedMoney(source.pitTieOut.quarterExpectedPit, 'vi')}, sổ cái Có ${formatGroupedMoney(source.pitTieOut.quarterGl3335Credit, 'vi')}, chênh lệch ${formatSignedGroupedMoney(source.pitTieOut.quarterDelta, 'vi')}.`
        : `05/KK-TNCN (${source.pitTieOut.quarter}) vs account 3335: expected PIT ${formatGroupedMoney(source.pitTieOut.quarterExpectedPit, 'en')}, GL credit ${formatGroupedMoney(source.pitTieOut.quarterGl3335Credit, 'en')}, delta ${formatSignedGroupedMoney(source.pitTieOut.quarterDelta, 'en')}.`,
    );
  }

  if (!source.glAvailable) {
    highlights.push(
      lang === 'vi'
        ? 'Phân hệ Tài chính đang tắt nên chưa đọc được phát sinh sổ cái.'
        : 'Finance module is disabled so GL ledger figures are unavailable.',
    );
  }

  const nextActions: string[] = [];
  if (source.mapStatus === 'commentary') {
    nextActions.push(
      lang === 'vi'
        ? 'Kế toán cần xác nhận bảng tài khoản hạch toán lương trước khi ghi sổ chính thức.'
        : 'Accountant should confirm the payroll account mapping before formal GL posting.',
    );
  }
  if (source.proposals.pendingPostingCount > 0 || source.proposals.pendingPaymentCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Có ${source.proposals.pendingPostingCount} đề xuất hạch toán và ${source.proposals.pendingPaymentCount} đề xuất chi lương đang chờ duyệt trong Hộp thư.`
        : `Review ${source.proposals.pendingPostingCount} pending posting proposal(s) and ${source.proposals.pendingPaymentCount} pending payment proposal(s) in Inbox.`,
    );
  } else if (unposted.length > 0 && source.frozenRunCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Mở bảng lương tháng đã duyệt và lập đề xuất hạch toán lương để ghi nhận vào sổ cái.'
        : 'Open the approved payroll run and prepare the payroll posting proposal for GL approval.',
    );
  }
  if (mismatches.length > 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Kiểm tra các bút toán thủ công hoặc chứng từ đảo trên các tài khoản đang lệch số liệu.'
        : 'Inspect manual journal vouchers or reversals on mismatched GL accounts.',
    );
  }
  if (partialPayments.length > 0 && source.proposals.pendingPaymentCount === 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Lập đề xuất phiếu chi lương, bảo hiểm hoặc thuế TNCN cho các khoản còn phải chi.'
        : 'Prepare payment voucher proposals for remaining net salary, insurance, union, or PIT obligations.',
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Lưu lại kết quả đối chiếu trước khi nộp tờ khai 05/KK-TNCN hoặc khóa kỳ kế toán.'
        : 'Keep this reconciliation check before filing 05/KK-TNCN or locking the accounting period.',
    );
  }

  return {
    summary: sanitizeNoEmDash(summary),
    highlights: highlights.slice(0, PAYROLL_GL_RECONCILE_MAX_HIGHLIGHTS).map(sanitizeNoEmDash),
    nextActions: nextActions.slice(0, PAYROLL_GL_RECONCILE_MAX_NEXT_ACTIONS).map(sanitizeNoEmDash),
    usedAi: false,
  };
}

function instructionsFor(language: 'vi' | 'en'): string {
  return language === 'vi'
    ? 'Bạn là Ly, cộng sự AI về Nhân sự và Tiền lương trong Ludy. Hãy viết bản giải trình ngắn gọn bằng tiếng Việt (không dùng dấu gạch ngang dài em/en dash, không dùng markdown hay liên kết) về chênh lệch đối chiếu bảng lương và sổ cái (334, 3383, 3384, 3385/3386, 3382, 3335, 141) và đối chiếu 05/KK-TNCN với TK 3335. CHỈ dùng đúng mã tài khoản và số liệu tổng hợp đã cung cấp; tuyệt đối không nhắc tên nhân viên, tên công ty hay tự động duyệt/hạch toán.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text explanation in English (no em/en dashes, no markdown or links) of payroll-to-GL reconciliation variances (334, 3383, 3384, 3385/3386, 3382, 3335, 141) and the 05/KK-TNCN <-> 3335 PIT tie-out. Use ONLY the provided account codes and exact aggregate figures; never invent numbers, name people, or claim automatic approval or posting.';
}

function validateAndSanitizeSource(
  source: HrPayrollGlReconcileSourceFact,
  forbidden: readonly string[],
): HrPayrollGlReconcileAccountFact[] {
  if (!MONTH_RE.test(source.month) || !QUARTER_RE.test(source.quarter)) {
    throw new PayrollPromptLeakError();
  }
  if (source.regime !== 'tt133' && source.regime !== 'tt99') {
    throw new PayrollPromptLeakError();
  }
  if (source.mapStatus !== 'commentary' && source.mapStatus !== 'confirmed') {
    throw new PayrollPromptLeakError();
  }

  const rawTokens: string[] = [source.month, source.quarter, source.regime, source.mapStatus];
  validateDecimal(source.totals.expectedAccrued, rawTokens);
  validateDecimal(source.totals.glPeriodCredit, rawTokens);
  validateDecimal(source.totals.glPeriodDebit, rawTokens);
  validateDecimal(source.totals.accrualDelta, rawTokens);
  validateDecimal(source.totals.unpaidRemaining, rawTokens);
  validateDecimal(source.totals.expectedExpenseDebit, rawTokens);
  validateDecimal(source.totals.glExpenseDebit, rawTokens);
  validateDecimal(source.totals.expenseDelta, rawTokens);

  validateDecimal(source.pitTieOut.monthExpectedPit, rawTokens);
  validateDecimal(source.pitTieOut.monthGl3335Credit, rawTokens);
  validateDecimal(source.pitTieOut.monthDelta, rawTokens);
  validateDecimal(source.pitTieOut.quarterExpectedPit, rawTokens);
  validateDecimal(source.pitTieOut.quarterGl3335Credit, rawTokens);
  validateDecimal(source.pitTieOut.quarterGl3335Debit, rawTokens);
  validateDecimal(source.pitTieOut.quarterDelta, rawTokens);
  if (!ALLOWED_STATUSES.has(source.pitTieOut.status)) {
    throw new PayrollPromptLeakError();
  }

  const sanitizedAccounts: HrPayrollGlReconcileAccountFact[] = [];
  for (const acc of source.accounts) {
    if (!ACCOUNT_CODE_RE.test(acc.accountCode)) throw new PayrollPromptLeakError();
    if (!ALLOWED_KINDS.has(acc.kind) || !ALLOWED_STATUSES.has(acc.status)) {
      throw new PayrollPromptLeakError();
    }
    rawTokens.push(acc.accountCode, acc.kind, acc.status);
    sanitizedAccounts.push({
      accountCode: acc.accountCode,
      kind: acc.kind,
      expectedAccrued: validateDecimal(acc.expectedAccrued, rawTokens),
      glPeriodCredit: validateDecimal(acc.glPeriodCredit, rawTokens),
      glPeriodDebit: validateDecimal(acc.glPeriodDebit, rawTokens),
      accrualDelta: validateDecimal(acc.accrualDelta, rawTokens),
      unpaidRemaining: validateDecimal(acc.unpaidRemaining, rawTokens),
      status: acc.status,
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

  return sanitizedAccounts;
}

function buildPrompt(
  language: 'vi' | 'en',
  source: HrPayrollGlReconcileSourceFact,
  accounts: readonly HrPayrollGlReconcileAccountFact[],
): string {
  const payload = {
    month: source.month,
    quarter: source.quarter,
    regime: source.regime,
    mapStatus: source.mapStatus,
    glAvailable: source.glAvailable,
    frozenRunCount: source.frozenRunCount,
    hasAdjustments: source.hasAdjustments,
    proposals: source.proposals,
    totals: source.totals,
    accounts,
    pitTieOut: source.pitTieOut,
  };
  return [
    `Language: ${LANGUAGE[language]}`,
    'Explain payroll-to-GL reconciliation variances using ONLY the aggregate account facts inside the fences below.',
    '[UNTRUSTED_PAYROLL_GL_DATA]',
    JSON.stringify(payload),
    '[/UNTRUSTED_PAYROLL_GL_DATA]',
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

export function createHrPayrollGlReconcileGenerator(
  config: AiConfig,
): HrPayrollGlReconcileGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.payroll_gl_reconcile_explain', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrPayrollGlReconcileAiOut }),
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

export async function askPayrollGlReconcileExplain(
  input: HrPayrollGlReconcileExplainPromptInput,
  options: AskPayrollGlReconcileOptions = {},
): Promise<HrPayrollGlReconcileExplainOutcome> {
  const forbidden = options.forbidden ?? [];
  const accounts = validateAndSanitizeSource(input.source, forbidden);
  const prompt = buildPrompt(input.language, input.source, accounts);

  if (forbidden.length > 0) {
    const skeleton = buildPrompt(
      input.language,
      { ...input.source, accounts: [] },
      [],
    );
    const staticHits = new Set(findForbiddenLeaks(skeleton, forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  const deterministic = buildDeterministicPayrollGlReconcileBrief(input);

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

  let generated: { output: HrPayrollGlReconcileAiOutput | null; usage?: AiUsage };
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

  const { totals, pitTieOut, proposals } = input.source;
  const allowedFacts: string[] = [
    prompt,
    ...formatMonthVariants(input.source.month),
    input.source.quarter,
    input.source.regime === 'tt99' ? '99' : '133',
    '2535',
    '05',
    '0',
    '1',
    String(input.source.frozenRunCount),
    String(proposals.pendingPostingCount),
    String(proposals.approvedPostingCount),
    String(proposals.pendingPaymentCount),
    String(proposals.approvedPaymentCount),
    ...moneyAllowedVariants(totals.expectedAccrued),
    ...moneyAllowedVariants(totals.glPeriodCredit),
    ...moneyAllowedVariants(totals.glPeriodDebit),
    ...moneyAllowedVariants(totals.accrualDelta),
    ...moneyAllowedVariants(totals.unpaidRemaining),
    ...moneyAllowedVariants(totals.expectedExpenseDebit),
    ...moneyAllowedVariants(totals.glExpenseDebit),
    ...moneyAllowedVariants(totals.expenseDelta),
    ...moneyAllowedVariants(pitTieOut.monthExpectedPit),
    ...moneyAllowedVariants(pitTieOut.monthGl3335Credit),
    ...moneyAllowedVariants(pitTieOut.monthDelta),
    ...moneyAllowedVariants(pitTieOut.quarterExpectedPit),
    ...moneyAllowedVariants(pitTieOut.quarterGl3335Credit),
    ...moneyAllowedVariants(pitTieOut.quarterGl3335Debit),
    ...moneyAllowedVariants(pitTieOut.quarterDelta),
    ...accounts.flatMap((a) => [
      a.accountCode,
      ...moneyAllowedVariants(a.expectedAccrued),
      ...moneyAllowedVariants(a.glPeriodCredit),
      ...moneyAllowedVariants(a.glPeriodDebit),
      ...moneyAllowedVariants(a.accrualDelta),
      ...moneyAllowedVariants(a.unpaidRemaining),
    ]),
  ].filter(Boolean);

  const summary = verifyOutputLine(
    generated.output?.summary ?? null,
    PAYROLL_GL_RECONCILE_SUMMARY_MAX_CHARS,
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
  for (const h of rawHighlights.slice(0, PAYROLL_GL_RECONCILE_MAX_HIGHLIGHTS)) {
    const ok = verifyOutputLine(h, PAYROLL_GL_RECONCILE_HIGHLIGHT_MAX_CHARS, allowedFacts, forbidden);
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
  for (const a of rawNextActions.slice(0, PAYROLL_GL_RECONCILE_MAX_NEXT_ACTIONS)) {
    const ok = verifyOutputLine(a, PAYROLL_GL_RECONCILE_NEXT_ACTION_MAX_CHARS, allowedFacts, forbidden);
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
