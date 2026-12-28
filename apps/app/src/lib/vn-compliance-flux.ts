// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the VN Tax Compliance & Balance Flux panel inside /accounting (Wave 33-4, Refs #13541).
// Strictly deterministic, zero React/DOM imports, exact decimal.js arithmetic for all money values.
import type {
  FinanceExpenseVariance,
  TaxRiskFindingContract,
  TaxRiskSeverityContract,
} from '@ludy/kernel-contract';
import {
  Decimal,
  resolveLegalCitation,
  resolveNonCashPaymentLegalRefId,
  type LegalCitationId,
} from '@ludy/l10n-vn';

export const SERVER_FINDING_CODE_ALIASES: Readonly<Record<string, string>> = {
  vat_rate_split_estimate: 'rate_split_warnings',
  input_vat_133_mismatch: 'vat_133_input_mismatch',
  output_vat_3331_mismatch: 'vat_3331_output_mismatch',
  bank_112_balance_mismatch: 'bank_balance_mismatch',
  negative_cash_111_days: 'negative_cash_days',
  bank_statement_balance_break: 'bank_balance_breaks',
  open_staff_advances_141: 'open_staff_advances',
  manual_bank_112_vouchers: 'manual_bank_vouchers',
  payroll_334_debit_overpayment: 'payroll_334_debit_balance',
  payroll_338_debit_overpayment: 'payroll_338_debit_balance',
  stock_156_ledger_mismatch: 'stock_156_inventory_mismatch',
};

export const COMPLIANCE_SEVERITY_FILTERS = ['all', 'high', 'medium', 'low'] as const;
export type ComplianceSeverityFilter = (typeof COMPLIANCE_SEVERITY_FILTERS)[number];

export interface ComplianceSeverityCounts {
  all: number;
  high: number;
  medium: number;
  low: number;
}

export interface BalanceFluxRow {
  code: string;
  name: string | null;
  prior: string | null;
  current: string;
  delta: string | null;
  percent: string | null;
  direction: 'up' | 'down' | 'flat';
  isNew: boolean;
  vouchers: number;
}

export function countFindingsBySeverity(
  findings: readonly Pick<TaxRiskFindingContract, 'severity'>[],
): ComplianceSeverityCounts {
  let high = 0;
  let medium = 0;
  let low = 0;
  for (const finding of findings) {
    if (finding.severity === 'high') high += 1;
    else if (finding.severity === 'medium') medium += 1;
    else low += 1;
  }
  return { all: findings.length, high, medium, low };
}

const SEVERITY_RANK: Readonly<Record<TaxRiskSeverityContract, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

function citationSearchText(legalRefId: string | null | undefined, asOfDate: string): string {
  if (!legalRefId || legalRefId.trim().length === 0) return '';
  try {
    const resolved = resolveLegalCitation(legalRefId, asOfDate);
    if (!resolved) return '';
    return `${resolved.citation.shortCode} ${resolved.citation.titleVi} ${resolved.citation.titleEn}`;
  } catch {
    return '';
  }
}

export function filterComplianceFindings<
  T extends Pick<TaxRiskFindingContract, 'pair' | 'code' | 'severity' | 'legalRefId' | 'asOfDate'>,
>(
  findings: readonly T[],
  severityFilter: ComplianceSeverityFilter,
  query = '',
  month?: string,
): T[] {
  const needle = query.trim().toLowerCase();
  return [...findings]
    .filter((item) => {
      if (severityFilter !== 'all' && item.severity !== severityFilter) return false;
      if (!needle) return true;
      const asOfDate = resolveComplianceCitationDate(item, month ?? '2026-01');
      const citationId = resolveComplianceCitationId(item, asOfDate);
      const citationText = citationSearchText(citationId, asOfDate);
      const haystack = `${item.code} ${item.pair} ${item.legalRefId ?? ''} ${citationText}`.toLowerCase();
      return haystack.includes(needle);
    })
    .sort((a, b) => {
      const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (rankDiff !== 0) return rankDiff;
      return a.code.localeCompare(b.code);
    });
}

function normalizeDecimalString(raw: string): string {
  const trimmed = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return '0';
  const d = new Decimal(trimmed);
  return d.isZero() ? '0' : d.toFixed();
}

export function buildBalanceFluxRows(
  variance: Pick<FinanceExpenseVariance, 'lines'> | null | undefined,
): BalanceFluxRow[] {
  if (!variance) return [];
  return variance.lines.map((line) => {
    const prior = line.previous.basis !== null ? normalizeDecimalString(line.previous.basis) : null;
    const current = normalizeDecimalString(line.amount);
    const delta = line.previous.change !== null ? normalizeDecimalString(line.previous.change) : null;
    // Derive direction and isNew strictly from the previous-month basis displayed in this table
    // (line.direction / line.isNew may reflect the 3-month average when line.against === 'average').
    const deltaDec = delta !== null ? new Decimal(delta) : null;
    const direction: BalanceFluxRow['direction'] =
      deltaDec === null || deltaDec.isZero() ? 'flat' : deltaDec.greaterThan(0) ? 'up' : 'down';
    const isNew =
      prior !== null &&
      new Decimal(prior).isZero() &&
      deltaDec !== null &&
      !deltaDec.isZero();
    return {
      code: line.code,
      name: line.name,
      prior,
      current,
      delta,
      percent: line.previous.percent,
      direction,
      isNew,
      vouchers: line.vouchers,
    };
  });
}

/** Computes exact decimal delta (current - baseline) without JS floating-point arithmetic. */
export function computeDecimalDelta(
  current: string | null | undefined,
  baseline: string | null | undefined,
): string | null {
  if (current === null || current === undefined || baseline === null || baseline === undefined) {
    return null;
  }
  const c = current.trim();
  const b = baseline.trim();
  if (!/^-?\d+(\.\d+)?$/.test(c) || !/^-?\d+(\.\d+)?$/.test(b)) return null;
  const diff = new Decimal(c).minus(new Decimal(b));
  return diff.isZero() ? '0' : diff.toFixed();
}

export function formatFluxPercent(
  percent: string | null | undefined,
  direction: 'up' | 'down' | 'flat' | null | undefined,
  locale: 'vi' | 'en',
): string | null {
  if (percent === null || percent === undefined) return null;
  const trimmed = percent.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
  const abs = trimmed.replace(/^-/, '');
  const formatted = locale === 'vi' ? abs.replace('.', ',') : abs;
  if (new Decimal(abs).isZero() || direction === 'flat') return `${formatted}%`;
  const sign = trimmed.startsWith('-') || direction === 'down' ? '-' : '+';
  return `${sign}${formatted}%`;
}

export function monthEndIsoDate(month: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) return '2025-07-01';
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return `${match[1]}-${match[2]}-${String(lastDay).padStart(2, '0')}`;
}

export function resolveComplianceCitationDate(
  finding: Pick<TaxRiskFindingContract, 'asOfDate'>,
  month: string,
): string {
  if (finding.asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(finding.asOfDate)) {
    return finding.asOfDate;
  }
  return monthEndIsoDate(month);
}

const NON_CASH_FINDING_CODES = new Set<string>([
  'non_cash_invoice_unchecked',
  'cash_voucher_above_threshold',
]);

export function resolveComplianceCitationId(
  finding: Pick<TaxRiskFindingContract, 'code' | 'legalRefId'>,
  asOfDate: string,
): LegalCitationId | string | null {
  if (finding.legalRefId && finding.legalRefId.trim().length > 0) {
    return finding.legalRefId;
  }
  if (NON_CASH_FINDING_CODES.has(finding.code)) {
    return resolveNonCashPaymentLegalRefId(asOfDate);
  }
  return null;
}

export function isMonthNotEndedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; data?: { code?: unknown }; message?: unknown };
  if (record.code === 'MONTH_NOT_ENDED' || record.data?.code === 'MONTH_NOT_ENDED') return true;
  return typeof record.message === 'string' && record.message.includes('MONTH_NOT_ENDED');
}
