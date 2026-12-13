// SPDX-License-Identifier: AGPL-3.0-only
// Stage 26 S26-1 (#8608): Ly's zero-PII BHXH C12-TS fund-by-fund reconciliation explainer (`hr.payroll_bhxh_reconcile_explain`).
// Strictly reads anonymized fund codes (3383/3384/3385-3386/3382) + decimal totals, C12 variance counts,
// D02-LT movement counts, and TK1-TS insurance-number readiness counts: ZERO employee names, CCCD, BHXH numbers,
// bank accounts, entity names, or UUIDs ever enter the prompt.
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

export const BHXH_RECONCILE_SUMMARY_MAX_CHARS = 800;
export const BHXH_RECONCILE_HIGHLIGHT_MAX_CHARS = 240;
export const BHXH_RECONCILE_MAX_HIGHLIGHTS = 6;
export const BHXH_RECONCILE_NEXT_ACTION_MAX_CHARS = 220;
export const BHXH_RECONCILE_MAX_NEXT_ACTIONS = 4;

export type HrPayrollBhxhReconcileAiStatus = 'used' | 'off' | 'over_budget' | 'error';
export type HrPayrollBhxhReconcileAiReason = 'ok' | 'off' | 'over_budget' | 'error' | 'refused';
export type HrBhxhFundPromptStatus = 'matched' | 'partial_payment' | 'mismatch' | 'unposted' | 'not_due';
export type HrBhxhFundPromptCode = 'social' | 'health' | 'unemployment' | 'union';

export interface HrPayrollBhxhReconcileFundFact {
  fund: HrBhxhFundPromptCode;
  accountCode: string;
  payrollEmployee: string;
  payrollEmployer: string;
  payrollTotal: string;
  glCredit: string;
  glDebit: string;
  glClosingCredit: string;
  delta: string;
  unpaidRemaining: string;
  status: HrBhxhFundPromptStatus;
}

export interface HrPayrollBhxhReconcileSourceFact {
  month: string;
  regime: 'tt133' | 'tt99';
  glAvailable: boolean;
  approvedRunCount: number;
  payrollEmployeeTotal: string;
  payrollEmployerTotal: string;
  payrollUnionFeeTotal: string;
  payrollTotalInsurance: string;
  funds: readonly HrPayrollBhxhReconcileFundFact[];
  c12: {
    imported: boolean;
    status: string | null;
    c12Total: string;
    payrollBhxhTotal: string;
    diffTotal: string;
    missingCount: number;
    extraCount: number;
    diffCount: number;
  };
  movements: {
    d02Increase: number;
    d02Adjust: number;
    d02Decrease: number;
    d02Total: number;
  };
  tk1ts: {
    activeEmployeeCount: number;
    withInsuranceCount: number;
    missingInsuranceCount: number;
    erasedCount: number;
  };
}

export interface HrPayrollBhxhReconcileExplainPromptInput {
  language: 'vi' | 'en';
  source: HrPayrollBhxhReconcileSourceFact;
}

export interface HrPayrollBhxhReconcileDeterministicBrief {
  summary: string;
  highlights: string[];
  nextActions: string[];
  usedAi: false;
}

export interface HrPayrollBhxhReconcileExplainOutcome {
  status: HrPayrollBhxhReconcileAiStatus;
  summary: string | null;
  highlights: string[];
  nextActions: string[];
  deterministic: HrPayrollBhxhReconcileDeterministicBrief;
  usedAi: boolean;
  ai: {
    ok: boolean;
    reason: HrPayrollBhxhReconcileAiReason;
  };
}

export const zHrPayrollBhxhReconcileAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 plain factual sentences summarizing BHXH/BHYT/BHTN/KPCD fund-by-fund reconciliation (3383/3384/3385-3386/3382), C12 variance, D02-LT movements, and TK1-TS readiness (max ${BHXH_RECONCILE_SUMMARY_MAX_CHARS} chars). Use ONLY provided exact numbers. Zero employee names, zero BHXH numbers, zero legal entity names, zero UUIDs.`,
    ),
  highlights: z
    .array(z.string().max(BHXH_RECONCILE_HIGHLIGHT_MAX_CHARS))
    .max(BHXH_RECONCILE_MAX_HIGHLIGHTS)
    .describe(
      'Up to 6 short plain-text findings covering mismatched/unposted/unpaid funds (3383/3384/3385/3386/3382), C12 discrepancy counts, D02-LT changes, and missing TK1-TS insurance numbers.',
    ),
  nextActions: z
    .array(z.string().max(BHXH_RECONCILE_NEXT_ACTION_MAX_CHARS))
    .max(BHXH_RECONCILE_MAX_NEXT_ACTIONS)
    .describe(
      'Up to 4 short human-only review actions (import/confirm C12, post payroll GL, remit remaining 338x funds, prepare D02-LT or collect missing TK1-TS insurance numbers). Never claim automatic posting, payment, or BHXH portal filing.',
    ),
});
export type HrPayrollBhxhReconcileAiOutput = z.infer<typeof zHrPayrollBhxhReconcileAiOut>;

export type HrPayrollBhxhReconcileGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrPayrollBhxhReconcileAiOutput | null; usage?: AiUsage }>;

export interface AskPayrollBhxhReconcileOptions {
  aiEnabled?: boolean;
  generate?: HrPayrollBhxhReconcileGenerator | null;
  aiDisabledReason?: Exclude<HrPayrollBhxhReconcileAiStatus, 'used'>;
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const FENCE_RE = /\[\/?\s{0,4}UNTRUSTED_BHXH_RECONCILE_DATA\s{0,4}\]/iu;
const FENCE_GLOBAL_RE = /\[\/?\s{0,4}UNTRUSTED_BHXH_RECONCILE_DATA\s{0,4}\]/giu;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const DECIMAL_RE = /^-?\d{1,15}(?:\.\d{1,4})?$/u;
const ACCOUNT_CODE_RE = /^338[23456]$/u;

const ALLOWED_FUNDS = new Set<string>(['social', 'health', 'unemployment', 'union']);
const ALLOWED_STATUSES = new Set<string>([
  'matched',
  'partial_payment',
  'mismatch',
  'unposted',
  'not_due',
]);
const ALLOWED_C12_STATUSES = new Set<string>(['previewed', 'confirmed']);

const FORBIDDEN_AUTO_MUTATE_RE =
  /(?<![\p{L}\p{N}])(?:auto-?approv(?:e|ed|ing)|auto-?pay(?:ing)?|auto-?paid|auto-?post(?:ed|ing)?|auto-?fil(?:e|ed|ing)|auto-?submit(?:ted|ting)?|automatically\s+(?:approved|paid|posted|filed|submitted)|tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|thanh\s{1,4}toán|hạch\s{1,4}toán|nộp\s{1,4}bảo\s{1,4}hiểm|nộp\s{1,4}tờ\s{1,4}khai|ký\s{1,4}nộp)|đã\s{1,4}tự\s{1,4}động\s{1,4}(?:duyệt|phê\s{1,4}duyệt|chi\s{1,4}trả|hạch\s{1,4}toán|nộp))(?![\p{L}\p{N}])/iu;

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
): Exclude<HrPayrollBhxhReconcileAiStatus, 'used'> | null {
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

function statusLabel(status: HrBhxhFundPromptStatus, lang: 'vi' | 'en'): string {
  if (lang === 'en') {
    if (status === 'matched') return 'matched';
    if (status === 'unposted') return 'unposted in GL';
    if (status === 'partial_payment') return 'posted, payment remaining';
    if (status === 'mismatch') return 'mismatch';
    return 'not due';
  }
  if (status === 'matched') return 'đã khớp và nộp đủ';
  if (status === 'unposted') return 'chưa ghi sổ';
  if (status === 'partial_payment') return 'đã ghi sổ, còn phải nộp';
  if (status === 'mismatch') return 'lệch số liệu';
  return 'không phát sinh';
}

function fundLabel(fund: HrBhxhFundPromptCode, lang: 'vi' | 'en'): string {
  if (lang === 'en') {
    if (fund === 'social') return 'Social insurance';
    if (fund === 'health') return 'Health insurance';
    if (fund === 'unemployment') return 'Unemployment insurance';
    return 'Trade union fee';
  }
  if (fund === 'social') return 'BHXH';
  if (fund === 'health') return 'BHYT';
  if (fund === 'unemployment') return 'BHTN';
  return 'KPCĐ';
}

export function buildDeterministicBhxhReconcileBrief(
  input: HrPayrollBhxhReconcileExplainPromptInput,
): HrPayrollBhxhReconcileDeterministicBrief {
  const { language: lang, source } = input;
  const regimeLabel = source.regime === 'tt99' ? 'TT99' : 'TT133';
  const unposted = source.funds.filter((f) => f.status === 'unposted');
  const mismatches = source.funds.filter((f) => f.status === 'mismatch');
  const partialPayments = source.funds.filter((f) => f.status === 'partial_payment');
  const totalUnpaid = source.funds.reduce((acc, f) => acc.plus(dec(f.unpaidRemaining)), dec('0'));

  let summary: string;
  if (source.approvedRunCount === 0 && source.funds.every((f) => f.status === 'not_due')) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}): chưa có kỳ lương đã duyệt và chưa phát sinh số dư TK 3383/3384/${source.regime === 'tt99' ? '3386' : '3385'}/3382.`
        : `Month ${source.month} (${regimeLabel}): no approved payroll run and zero GL activity on 3383/3384/${source.regime === 'tt99' ? '3386' : '3385'}/3382.`;
  } else if (
    mismatches.length === 0 &&
    unposted.length === 0 &&
    partialPayments.length === 0 &&
    (!source.c12.imported ||
      (dec(source.c12.diffTotal).isZero() &&
        source.c12.missingCount === 0 &&
        source.c12.extraCount === 0 &&
        source.c12.diffCount === 0))
  ) {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}): tổng quỹ BHXH & KPCĐ: ${formatGroupedMoney(source.payrollTotalInsurance, 'vi')} (NLĐ: ${formatGroupedMoney(source.payrollEmployeeTotal, 'vi')}, đơn vị: ${formatGroupedMoney(source.payrollEmployerTotal, 'vi')}, KPCĐ: ${formatGroupedMoney(source.payrollUnionFeeTotal, 'vi')}) đã khớp sổ cái và nộp đủ.`
        : `Month ${source.month} (${regimeLabel}): total BHXH & union obligation: ${formatGroupedMoney(source.payrollTotalInsurance, 'en')} (employee: ${formatGroupedMoney(source.payrollEmployeeTotal, 'en')}, employer: ${formatGroupedMoney(source.payrollEmployerTotal, 'en')}, union: ${formatGroupedMoney(source.payrollUnionFeeTotal, 'en')}) matches GL and is fully remitted.`;
  } else {
    summary =
      lang === 'vi'
        ? `Tháng ${source.month} (${regimeLabel}): tổng nghĩa vụ bảo hiểm & KPCĐ: ${formatGroupedMoney(source.payrollTotalInsurance, 'vi')}, còn phải nộp: ${formatGroupedMoney(totalUnpaid.toFixed(), 'vi')}. Có ${unposted.length} quỹ chưa ghi sổ, ${mismatches.length} quỹ lệch sổ cái, ${partialPayments.length} quỹ còn phải nộp.`
        : `Month ${source.month} (${regimeLabel}): total insurance & union obligation: ${formatGroupedMoney(source.payrollTotalInsurance, 'en')}, remaining unpaid: ${formatGroupedMoney(totalUnpaid.toFixed(), 'en')}. Counts: ${unposted.length} unposted, ${mismatches.length} mismatch, ${partialPayments.length} payment remaining.`;
  }

  const highlights: string[] = [];
  for (const row of source.funds) {
    if (row.status === 'not_due' || row.status === 'matched') continue;
    if (highlights.length >= BHXH_RECONCILE_MAX_HIGHLIGHTS - 2) break;
    highlights.push(
      lang === 'vi'
        ? `${fundLabel(row.fund, 'vi')} TK ${row.accountCode} (${statusLabel(row.status, 'vi')}): bảng lương: ${formatGroupedMoney(row.payrollTotal, 'vi')}, sổ cái Có: ${formatGroupedMoney(row.glCredit, 'vi')}, chênh lệch: ${formatSignedGroupedMoney(row.delta, 'vi')}, còn phải nộp: ${formatGroupedMoney(row.unpaidRemaining, 'vi')}.`
        : `${fundLabel(row.fund, 'en')} (${row.accountCode}, ${statusLabel(row.status, 'en')}): payroll: ${formatGroupedMoney(row.payrollTotal, 'en')}, GL credit: ${formatGroupedMoney(row.glCredit, 'en')}, delta: ${formatSignedGroupedMoney(row.delta, 'en')}, unpaid: ${formatGroupedMoney(row.unpaidRemaining, 'en')}.`,
    );
  }

  if (source.c12.imported) {
    highlights.push(
      lang === 'vi'
        ? `Thông báo C12: ${formatGroupedMoney(source.c12.c12Total, 'vi')} so với BHXH bảng lương: ${formatGroupedMoney(source.c12.payrollBhxhTotal, 'vi')} (chênh lệch: ${formatSignedGroupedMoney(source.c12.diffTotal, 'vi')}), thiếu trên C12: ${source.c12.missingCount}, dư trên C12: ${source.c12.extraCount}, lệch mức đóng: ${source.c12.diffCount}.`
        : `C12 notice: ${formatGroupedMoney(source.c12.c12Total, 'en')} vs payroll BHXH: ${formatGroupedMoney(source.c12.payrollBhxhTotal, 'en')} (diff: ${formatSignedGroupedMoney(source.c12.diffTotal, 'en')}), missing on C12: ${source.c12.missingCount}, extra on C12: ${source.c12.extraCount}, base mismatch: ${source.c12.diffCount}.`,
    );
  } else {
    highlights.push(
      lang === 'vi'
        ? `Chưa tải thông báo C12 tháng ${source.month}; chưa đối chiếu chi tiết từng lao động với cơ quan BHXH.`
        : `No C12 notice imported for ${source.month} yet; member-level BHXH portal tie-out is pending.`,
    );
  }

  if (source.movements.d02Total > 0 || source.tk1ts.missingInsuranceCount > 0) {
    highlights.push(
      lang === 'vi'
        ? `D02-LT: ${source.movements.d02Total} biến động (tăng: ${source.movements.d02Increase}, điều chỉnh: ${source.movements.d02Adjust}, giảm: ${source.movements.d02Decrease}); TK1-TS: ${source.tk1ts.missingInsuranceCount}/${source.tk1ts.activeEmployeeCount} nhân sự đang làm việc thiếu mã số BHXH.`
        : `D02-LT: ${source.movements.d02Total} movement(s) (increase: ${source.movements.d02Increase}, adjust: ${source.movements.d02Adjust}, decrease: ${source.movements.d02Decrease}); TK1-TS: ${source.tk1ts.missingInsuranceCount}/${source.tk1ts.activeEmployeeCount} active employee(s) missing BHXH number.`,
    );
  }

  if (!source.glAvailable && highlights.length < BHXH_RECONCILE_MAX_HIGHLIGHTS) {
    highlights.push(
      lang === 'vi'
        ? 'Phân hệ Tài chính đang tắt nên chưa đọc được số dư sổ cái TK 338x.'
        : 'Finance module is disabled so GL 338x figures are unavailable.',
    );
  }

  const nextActions: string[] = [];
  if (unposted.length > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Lập và duyệt đề xuất hạch toán bảng lương cho ${unposted.length} quỹ bảo hiểm chưa ghi sổ.`
        : `Prepare and approve payroll GL posting proposal for ${unposted.length} unposted fund(s).`,
    );
  }
  if (mismatches.length > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Kiểm tra chứng từ thủ công tại ${mismatches.length} quỹ đang lệch giữa bảng lương và sổ cái.`
        : `Inspect manual GL vouchers for ${mismatches.length} mismatched fund account(s).`,
    );
  }
  if (totalUnpaid.isPositive()) {
    nextActions.push(
      lang === 'vi'
        ? `Lập chứng từ chi nộp BHXH và KPCĐ cho số còn phải nộp: ${formatGroupedMoney(totalUnpaid.toFixed(), 'vi')}.`
        : `Prepare remittance voucher for remaining unpaid BHXH and union funds: ${formatGroupedMoney(totalUnpaid.toFixed(), 'en')}.`,
    );
  }
  if (
    !source.c12.imported ||
    source.c12.missingCount > 0 ||
    source.c12.extraCount > 0 ||
    source.c12.diffCount > 0
  ) {
    nextActions.push(
      lang === 'vi'
        ? source.c12.imported
          ? `Rà soát chênh lệch thông báo C12 và lập tờ khai D02-LT (${source.movements.d02Total} biến động) trước khi nộp.`
          : 'Tải tệp thông báo C12 từ cổng BHXH để đối chiếu từng lao động.'
        : source.c12.imported
          ? `Review C12 discrepancies and prepare D02-LT (${source.movements.d02Total} movement(s)) before filing.`
          : 'Import the C12 notice file from the BHXH portal for employee-level tie-out.',
    );
  } else if (source.tk1ts.missingInsuranceCount > 0) {
    nextActions.push(
      lang === 'vi'
        ? `Bổ sung mã số BHXH (TK1-TS) cho ${source.tk1ts.missingInsuranceCount} nhân sự đang làm việc trước khi xuất D02-LT.`
        : `Collect missing BHXH numbers (TK1-TS) for ${source.tk1ts.missingInsuranceCount} active employee(s) before D02-LT filing.`,
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      lang === 'vi'
        ? 'Lưu kết quả đối chiếu BHXH theo quỹ làm hồ sơ kiểm tra định kỳ.'
        : 'Retain this fund-by-fund BHXH reconciliation as monthly closing workpaper.',
    );
  }

  return {
    summary: sanitizeNoEmDash(summary),
    highlights: highlights.slice(0, BHXH_RECONCILE_MAX_HIGHLIGHTS).map(sanitizeNoEmDash),
    nextActions: nextActions.slice(0, BHXH_RECONCILE_MAX_NEXT_ACTIONS).map(sanitizeNoEmDash),
    usedAi: false,
  };
}

function instructionsFor(language: 'vi' | 'en'): string {
  return language === 'vi'
    ? 'Bạn là Ly, cộng sự AI về Nhân sự và Tiền lương trong Ludy. Hãy viết bản rà soát ngắn gọn bằng tiếng Việt (không dùng dấu gạch ngang dài em/en dash, không dùng markdown hay liên kết) về đối chiếu bảo hiểm xã hội và KPCĐ theo từng quỹ (3383, 3384, 3385/3386, 3382), thông báo C12, biến động D02-LT và mức sẵn sàng TK1-TS. Khi nêu số tiền hoặc số lượng ngay sau mã mẫu biểu hoặc số tài khoản, luôn tách bằng dấu hai chấm (ví dụ 3383: <số tiền>, C12: <số tiền>, D02-LT: <số lượng>, TK1-TS: <số lượng>), không viết khoảng trắng trực tiếp trước số tiền. CHỈ dùng đúng số liệu tổng hợp đã cung cấp; tuyệt đối không nhắc tên nhân viên, số BHXH, tên công ty hay tự động duyệt/hạch toán/nộp bảo hiểm.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text review in English (no em/en dashes, no markdown or links) of fund-by-fund BHXH and union reconciliation (3383, 3384, 3385/3386, 3382), C12 notice variance, D02-LT movements, and TK1-TS readiness. When citing an amount or count after an account or form code, always separate with a colon (for example 3383: <amount>, C12: <amount>, D02-LT: <count>, TK1-TS: <count>) rather than a bare space. Use ONLY the provided exact aggregate figures; never invent numbers, name individuals or entities, or claim automatic approval, posting, or filing.';
}

function validateAndSanitizeSource(
  source: HrPayrollBhxhReconcileSourceFact,
  forbidden: readonly string[],
): HrPayrollBhxhReconcileFundFact[] {
  if (!MONTH_RE.test(source.month)) {
    throw new PayrollPromptLeakError();
  }
  if (source.regime !== 'tt133' && source.regime !== 'tt99') {
    throw new PayrollPromptLeakError();
  }
  validateNonNegativeInt(source.approvedRunCount);
  if (source.funds.length > 4) {
    throw new PayrollPromptLeakError();
  }

  const rawTokens: string[] = [source.month, source.regime];
  validateDecimal(source.payrollEmployeeTotal, rawTokens);
  validateDecimal(source.payrollEmployerTotal, rawTokens);
  validateDecimal(source.payrollUnionFeeTotal, rawTokens);
  validateDecimal(source.payrollTotalInsurance, rawTokens);

  if (source.c12.status !== null && !ALLOWED_C12_STATUSES.has(source.c12.status)) {
    throw new PayrollPromptLeakError();
  }
  if (source.c12.status !== null) rawTokens.push(source.c12.status);
  validateDecimal(source.c12.c12Total, rawTokens);
  validateDecimal(source.c12.payrollBhxhTotal, rawTokens);
  validateDecimal(source.c12.diffTotal, rawTokens);
  validateNonNegativeInt(source.c12.missingCount);
  validateNonNegativeInt(source.c12.extraCount);
  validateNonNegativeInt(source.c12.diffCount);

  validateNonNegativeInt(source.movements.d02Increase);
  validateNonNegativeInt(source.movements.d02Adjust);
  validateNonNegativeInt(source.movements.d02Decrease);
  validateNonNegativeInt(source.movements.d02Total);

  validateNonNegativeInt(source.tk1ts.activeEmployeeCount);
  validateNonNegativeInt(source.tk1ts.withInsuranceCount);
  validateNonNegativeInt(source.tk1ts.missingInsuranceCount);
  validateNonNegativeInt(source.tk1ts.erasedCount);

  const sanitizedFunds: HrPayrollBhxhReconcileFundFact[] = [];
  for (const f of source.funds) {
    if (!ALLOWED_FUNDS.has(f.fund)) throw new PayrollPromptLeakError();
    if (!ACCOUNT_CODE_RE.test(f.accountCode)) throw new PayrollPromptLeakError();
    if (!ALLOWED_STATUSES.has(f.status)) throw new PayrollPromptLeakError();
    rawTokens.push(f.fund, f.accountCode, f.status);
    sanitizedFunds.push({
      fund: f.fund,
      accountCode: f.accountCode,
      payrollEmployee: validateDecimal(f.payrollEmployee, rawTokens),
      payrollEmployer: validateDecimal(f.payrollEmployer, rawTokens),
      payrollTotal: validateDecimal(f.payrollTotal, rawTokens),
      glCredit: validateDecimal(f.glCredit, rawTokens),
      glDebit: validateDecimal(f.glDebit, rawTokens),
      glClosingCredit: validateDecimal(f.glClosingCredit, rawTokens),
      delta: validateDecimal(f.delta, rawTokens),
      unpaidRemaining: validateDecimal(f.unpaidRemaining, rawTokens),
      status: f.status,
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

  return sanitizedFunds;
}

function buildPrompt(
  language: 'vi' | 'en',
  source: HrPayrollBhxhReconcileSourceFact,
  funds: readonly HrPayrollBhxhReconcileFundFact[],
): string {
  const payload = {
    month: source.month,
    regime: source.regime,
    glAvailable: source.glAvailable,
    approvedRunCount: source.approvedRunCount,
    payrollEmployeeTotal: source.payrollEmployeeTotal,
    payrollEmployerTotal: source.payrollEmployerTotal,
    payrollUnionFeeTotal: source.payrollUnionFeeTotal,
    payrollTotalInsurance: source.payrollTotalInsurance,
    funds,
    c12: source.c12,
    movements: source.movements,
    tk1ts: source.tk1ts,
  };
  return [
    `Language: ${LANGUAGE[language]}`,
    'Audit monthly BHXH/BHYT/BHTN/KPCD fund-by-fund reconciliation, C12 variance, D02-LT movements, and TK1-TS readiness using ONLY the aggregate facts inside the fences below.',
    '[UNTRUSTED_BHXH_RECONCILE_DATA]',
    JSON.stringify(payload),
    '[/UNTRUSTED_BHXH_RECONCILE_DATA]',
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

export function createHrPayrollBhxhReconcileGenerator(
  config: AiConfig,
): HrPayrollBhxhReconcileGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.payroll_bhxh_reconcile_explain', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrPayrollBhxhReconcileAiOut }),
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

export async function askPayrollBhxhReconcileExplain(
  input: HrPayrollBhxhReconcileExplainPromptInput,
  options: AskPayrollBhxhReconcileOptions = {},
): Promise<HrPayrollBhxhReconcileExplainOutcome> {
  const forbidden = options.forbidden ?? [];
  const funds = validateAndSanitizeSource(input.source, forbidden);
  const prompt = buildPrompt(input.language, input.source, funds);

  if (forbidden.length > 0) {
    const skeleton = buildPrompt(
      input.language,
      { ...input.source, funds: [] },
      [],
    );
    const staticHits = new Set(findForbiddenLeaks(skeleton, forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  const deterministic = buildDeterministicBhxhReconcileBrief(input);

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

  let generated: { output: HrPayrollBhxhReconcileAiOutput | null; usage?: AiUsage };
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
    s.regime === 'tt99' ? '99' : '133',
    '338',
    '3383',
    '3384',
    '3385',
    '3386',
    '3382',
    '12',
    '02',
    '1',
    '0',
    String(s.approvedRunCount),
    String(s.c12.missingCount),
    String(s.c12.extraCount),
    String(s.c12.diffCount),
    String(s.movements.d02Increase),
    String(s.movements.d02Adjust),
    String(s.movements.d02Decrease),
    String(s.movements.d02Total),
    String(s.tk1ts.activeEmployeeCount),
    String(s.tk1ts.withInsuranceCount),
    String(s.tk1ts.missingInsuranceCount),
    String(s.tk1ts.erasedCount),
    ...moneyAllowedVariants(s.payrollEmployeeTotal),
    ...moneyAllowedVariants(s.payrollEmployerTotal),
    ...moneyAllowedVariants(s.payrollUnionFeeTotal),
    ...moneyAllowedVariants(s.payrollTotalInsurance),
    ...moneyAllowedVariants(s.c12.c12Total),
    ...moneyAllowedVariants(s.c12.payrollBhxhTotal),
    ...moneyAllowedVariants(s.c12.diffTotal),
    ...funds.flatMap((f) => [
      f.accountCode,
      ...moneyAllowedVariants(f.payrollEmployee),
      ...moneyAllowedVariants(f.payrollEmployer),
      ...moneyAllowedVariants(f.payrollTotal),
      ...moneyAllowedVariants(f.glCredit),
      ...moneyAllowedVariants(f.glDebit),
      ...moneyAllowedVariants(f.glClosingCredit),
      ...moneyAllowedVariants(f.delta),
      ...moneyAllowedVariants(f.unpaidRemaining),
    ]),
  ].filter(Boolean);

  const summary = verifyOutputLine(
    generated.output?.summary ?? null,
    BHXH_RECONCILE_SUMMARY_MAX_CHARS,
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
  for (const h of rawHighlights.slice(0, BHXH_RECONCILE_MAX_HIGHLIGHTS)) {
    const ok = verifyOutputLine(h, BHXH_RECONCILE_HIGHLIGHT_MAX_CHARS, allowedFacts, forbidden);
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
  for (const a of rawNextActions.slice(0, BHXH_RECONCILE_MAX_NEXT_ACTIONS)) {
    const ok = verifyOutputLine(a, BHXH_RECONCILE_NEXT_ACTION_MAX_CHARS, allowedFacts, forbidden);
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
