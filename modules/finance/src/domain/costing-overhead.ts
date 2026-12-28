// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Wave 30-3 (Refs #13358): unassigned operating overhead allocation
// (VN TT133 642, TT99 641/642, Global US GAAP / UK GAAP / IFRS for SMEs 6100-6300) across
// active project/contract/department cost objects using revenue_share, direct_cost_share, or
// manual_pct (must sum to 100%). All arithmetic uses decimal.js (@ludy/l10n-vn) with exact
// last-line rounding (and a non-negative Hamilton fallback for degenerate tiny pools) so every
// allocated line and voucher ties 100% to the source overhead pool down to 1 minor unit.
import { createHash } from 'node:crypto';
import {
  COSTING_OVERHEAD_TAG_PREFIX,
  JOURNAL_VOUCHER_MAX_LINES,
  costingOverheadKey,
  costingOverheadPeriodPrefix,
  isInternationalRegime,
  type AccountingRegime,
  type CostObjectKind,
  type CostObjectTag,
  type CostingOverheadAccountPoolOut,
  type CostingOverheadAllocationLineOut,
  type CostingOverheadMethod,
  type CostingOverheadPreviewOut,
  type CostingOverheadProposalLineOut,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { projectPnlPrefixesFor, type ProjectPnlAccountPrefixes } from './costing-projects.ts';
import { canonical, minorUnits, roundToCurrency } from './money.ts';

type DecimalNum = InstanceType<typeof Decimal>;

const ZERO: DecimalNum = money('0');
const ONE_HUNDRED: DecimalNum = money('100');
const MANUAL_PCT_RE = /^\d{1,3}(\.\d{1,4})?$/;
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

export const OVERHEAD_ALLOCATION_DESCRIPTION_MAX = 300;
export const OVERHEAD_ALLOCATION_DIGEST_LEN = 12;

export type CostingOverheadErrorCode =
  | 'NO_OVERHEAD_TO_ALLOCATE'
  | 'NEGATIVE_OVERHEAD_BALANCE'
  | 'EMPTY_TARGETS'
  | 'DUPLICATE_TARGET'
  | 'RESERVED_TARGET_CODE'
  | 'INVALID_MANUAL_PCT'
  | 'MANUAL_PCT_SUM_INVALID'
  | 'NEGATIVE_BASIS'
  | 'ZERO_ALLOCATION_BASIS'
  | 'AMOUNT_SCALE'
  | 'TOO_MANY_LINES';

export class CostingOverheadError extends Error {
  readonly code: CostingOverheadErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: CostingOverheadErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CostingOverheadError';
    this.code = code;
    this.details = details;
  }
}

export interface OverheadPoolInput {
  readonly accountCode: string;
  readonly amount: string;
}

export interface OverheadTargetInput {
  readonly kind: CostObjectKind;
  readonly code: string;
  readonly id?: string | null | undefined;
  readonly basisAmount?: string | undefined;
  readonly manualPct?: string | undefined;
}

export interface BuildOverheadAllocationInput {
  readonly month: string;
  readonly from: string;
  readonly to: string;
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly currency: string;
  readonly method: CostingOverheadMethod;
  readonly sourceAccounts: readonly OverheadPoolInput[];
  readonly targets: readonly OverheadTargetInput[];
  readonly note?: string | undefined;
  readonly periodLocked?: boolean | undefined;
  readonly lockedThrough?: string | null | undefined;
  readonly existingProposalId?: string | null | undefined;
  readonly existingEntryId?: string | null | undefined;
}

export interface ParsedOverheadKey {
  readonly month: string;
  readonly digest: string | null;
}

const OVERHEAD_TAG_RE = /\[OHA:((?:20\d{2}|2100)-(?:0[1-9]|1[0-2]))(?::([0-9a-f]{12}))?\]$/i;

export function overheadPrefixesFor(regime: AccountingRegime): ProjectPnlAccountPrefixes {
  return projectPnlPrefixesFor(regime);
}

export function monthDateBounds(month: string): { from: string; to: string } {
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const m = Number(monthStr);
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return {
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function parseOverheadAllocationKey(description: string): ParsedOverheadKey | null {
  const upper = description.trimEnd().toUpperCase();
  if (!upper.includes(COSTING_OVERHEAD_TAG_PREFIX)) return null;
  const match = OVERHEAD_TAG_RE.exec(description.trimEnd());
  if (!match || !match[1]) return null;
  return {
    month: match[1],
    digest: match[2] ? match[2].toLowerCase() : null,
  };
}

function parseStrictDecimal(
  raw: string,
  label: string,
  code: CostingOverheadErrorCode = 'INVALID_MANUAL_PCT',
): DecimalNum {
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new CostingOverheadError(code, `Invalid decimal value for ${label}: ${raw}`);
  }
  return money(trimmed);
}

function normalizeTargetCode(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) {
    throw new CostingOverheadError('RESERVED_TARGET_CODE', 'Cost object code cannot be empty');
  }
  if (trimmed === 'UNASSIGNED' || trimmed === 'OTHER_ASSIGNED') {
    throw new CostingOverheadError('RESERVED_TARGET_CODE', `Reserved cost object code: ${trimmed}`, {
      code: trimmed,
    });
  }
  return trimmed;
}

/**
 * Allocates a single positive source pool across normalized targets using decimal.js:
 * - Standard path: ROUND_HALF_UP for every prior positive-weight line, exact remainder plug on
 *   the last positive-weight line so the sum equals `pool` exactly to 1 minor unit.
 * - Safeguard path: if extreme tiny-pool rounding makes the last plug negative, falls back to
 *   Hamilton largest-remainder allocation so every line stays non-negative and still ties 100%.
 */
export function allocatePoolExact(
  pool: DecimalNum,
  weights: readonly DecimalNum[],
  weightDenom: DecimalNum,
  currency: string,
): DecimalNum[] {
  const units = minorUnits(currency);
  const scaleStep = new Decimal(10).pow(-units);
  const result: DecimalNum[] = weights.map(() => ZERO);

  let lastPositiveIdx = -1;
  for (let i = 0; i < weights.length; i += 1) {
    if (weights[i]!.greaterThan(0)) lastPositiveIdx = i;
  }
  if (lastPositiveIdx === -1) {
    throw new CostingOverheadError('ZERO_ALLOCATION_BASIS', 'Allocation weights sum to zero');
  }

  let running = ZERO;
  let needsFallback = false;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    if (w.isZero()) continue;
    if (i === lastPositiveIdx) {
      const plug = pool.minus(running);
      if (plug.isNegative()) {
        needsFallback = true;
        break;
      }
      result[i] = plug;
    } else {
      const share = roundToCurrency(pool.times(w).dividedBy(weightDenom), currency);
      result[i] = share;
      running = running.plus(share);
    }
  }

  if (!needsFallback) return result;

  // Largest-remainder (Hamilton) fallback guarantees non-negative shares summing exactly to `pool`.
  const floored: DecimalNum[] = [];
  const remainders: Array<{ index: number; rem: DecimalNum }> = [];
  let floorSum = ZERO;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    if (w.isZero()) {
      floored.push(ZERO);
      continue;
    }
    const exact = pool.times(w).dividedBy(weightDenom);
    const down = exact.toDecimalPlaces(units, Decimal.ROUND_DOWN);
    floored.push(down);
    floorSum = floorSum.plus(down);
    remainders.push({ index: i, rem: exact.minus(down) });
  }
  remainders.sort((a, b) => {
    const cmp = b.rem.comparedTo(a.rem);
    if (cmp !== 0) return cmp;
    return b.index - a.index;
  });
  let leftoverUnits = pool.minus(floorSum).dividedBy(scaleStep).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  let cursor = 0;
  while (leftoverUnits.greaterThan(0) && remainders.length > 0) {
    const pick = remainders[cursor % remainders.length]!;
    floored[pick.index] = floored[pick.index]!.plus(scaleStep);
    leftoverUnits = leftoverUnits.minus(1);
    cursor += 1;
  }
  return floored;
}

function methodLabel(method: CostingOverheadMethod, international: boolean): string {
  if (international) {
    switch (method) {
      case 'revenue_share':
        return 'revenue share';
      case 'direct_cost_share':
        return 'direct cost share';
      case 'manual_pct':
        return 'manual percentage';
    }
  }
  switch (method) {
    case 'revenue_share':
      return 'tỷ trọng doanh thu';
    case 'direct_cost_share':
      return 'tỷ trọng giá vốn trực tiếp';
    case 'manual_pct':
      return 'tỷ lệ thủ công';
  }
}

export function buildOverheadVoucherDescription(
  month: string,
  method: CostingOverheadMethod,
  tag: string,
  regime: AccountingRegime,
  note?: string,
): string {
  const international = isInternationalRegime(regime);
  const base = international
    ? `Overhead allocation ${month} (${methodLabel(method, true)})`
    : `Phân bổ chi phí chung ${month} (${methodLabel(method, false)})`;
  const trimmedNote = note?.trim();
  if (trimmedNote && (trimmedNote.includes('[') || trimmedNote.includes(']'))) {
    throw new CostingOverheadError(
      'RESERVED_TARGET_CODE',
      international
        ? 'Brackets are reserved and cannot appear in the overhead allocation note.'
        : 'Không được dùng dấu ngoặc vuông [ ] trong ghi chú phân bổ chi phí chung.',
    );
  }
  const fullPrefix = trimmedNote ? `${base}: ${trimmedNote}` : base;
  const maxPrefixLen = Math.max(0, OVERHEAD_ALLOCATION_DESCRIPTION_MAX - tag.length - 1);
  return `${fullPrefix.slice(0, maxPrefixLen).trimEnd()} ${tag}`;
}

export function computeOverheadDigest(params: {
  month: string;
  legalEntityId: string;
  method: CostingOverheadMethod;
  currency: string;
  sourceAccounts: readonly { accountCode: string; amount: string }[];
  targets: readonly {
    kind: CostObjectKind;
    code: string;
    id: string | null;
    basisAmount: string;
    manualPct: string | null;
  }[];
}): string {
  const payload = JSON.stringify({
    month: params.month,
    legalEntityId: params.legalEntityId,
    method: params.method,
    currency: params.currency,
    sourceAccounts: params.sourceAccounts.map((a) => ({ accountCode: a.accountCode, amount: a.amount })),
    targets: params.targets.map((t) => ({
      kind: t.kind,
      code: t.code,
      id: t.id ? t.id.toLowerCase() : null,
      basisAmount: t.basisAmount,
      manualPct: t.manualPct,
    })),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, OVERHEAD_ALLOCATION_DIGEST_LEN);
}

export function buildOverheadAllocationPreview(input: BuildOverheadAllocationInput): CostingOverheadPreviewOut {
  const currency = input.currency.trim().toUpperCase();
  const units = minorUnits(currency);
  const international = isInternationalRegime(input.regime);

  // 1. Consolidate & validate source overhead accounts
  const poolMap = new Map<string, DecimalNum>();
  for (const row of input.sourceAccounts) {
    const code = row.accountCode.trim();
    if (!code) continue;
    const amt = parseStrictDecimal(row.amount, `account ${code}`, 'AMOUNT_SCALE');
    if (amt.decimalPlaces() > units) {
      throw new CostingOverheadError(
        'AMOUNT_SCALE',
        `Overhead balance for account ${code} (${row.amount}) exceeds ${currency} minor units (${units})`,
        { accountCode: code, amount: row.amount, currency, minorUnits: units },
      );
    }
    poolMap.set(code, (poolMap.get(code) ?? ZERO).plus(amt));
  }

  const activePools: Array<{ accountCode: string; amount: DecimalNum }> = [];
  let totalOverheadDec = ZERO;
  for (const [accountCode, amount] of [...poolMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (amount.isNegative()) {
      throw new CostingOverheadError(
        'NEGATIVE_OVERHEAD_BALANCE',
        international
          ? `Unassigned overhead account ${accountCode} has a negative net balance (${canonical(amount)}). Resolve credits before allocating.`
          : `Tài khoản chi phí chung chưa gắn dự án ${accountCode} có số dư âm (${canonical(amount)}). Hãy xử lý bút toán giảm trước khi phân bổ.`,
        { accountCode, amount: canonical(amount) },
      );
    }
    if (amount.greaterThan(0)) {
      activePools.push({ accountCode, amount });
      totalOverheadDec = totalOverheadDec.plus(amount);
    }
  }

  if (activePools.length === 0 || totalOverheadDec.isZero()) {
    throw new CostingOverheadError(
      'NO_OVERHEAD_TO_ALLOCATE',
      international
        ? `No unassigned overhead found in period ${input.month} to allocate.`
        : `Không có chi phí chung chưa gắn dự án trong tháng ${input.month} để phân bổ.`,
      { month: input.month },
    );
  }

  // 2. Validate & normalize targets
  if (input.targets.length === 0) {
    throw new CostingOverheadError(
      'EMPTY_TARGETS',
      international
        ? 'At least one target project, contract, or department is required for allocation.'
        : 'Cần ít nhất một dự án, hợp đồng hoặc phòng ban để phân bổ chi phí chung.',
    );
  }

  const seen = new Set<string>();
  const normalizedTargets: Array<{
    kind: CostObjectKind;
    code: string;
    id: string | null;
    basisDec: DecimalNum;
    manualPctDec: DecimalNum | null;
  }> = [];

  for (const t of input.targets) {
    const code = normalizeTargetCode(t.code);
    const key = `${t.kind}\0${code}`;
    if (seen.has(key)) {
      throw new CostingOverheadError(
        'DUPLICATE_TARGET',
        international
          ? `Duplicate allocation target: ${t.kind} ${code}`
          : `Trùng đối tượng phân bổ: ${t.kind} ${code}`,
        { kind: t.kind, code },
      );
    }
    seen.add(key);

    if (input.method === 'manual_pct') {
      const rawPct = t.manualPct?.trim();
      if (!rawPct || !MANUAL_PCT_RE.test(rawPct)) {
        throw new CostingOverheadError(
          'INVALID_MANUAL_PCT',
          international
            ? `Manual percentage is required (0 to 100, max 4 decimals) for ${code}.`
            : `Tỷ lệ phân bổ thủ công không hợp lệ cho ${code} (0 đến 100, tối đa 4 chữ số thập phân).`,
          { kind: t.kind, code, manualPct: t.manualPct ?? null },
        );
      }
      const pctDec = money(rawPct);
      if (pctDec.isNegative() || pctDec.greaterThan(ONE_HUNDRED)) {
        throw new CostingOverheadError(
          'INVALID_MANUAL_PCT',
          international
            ? `Manual percentage for ${code} must be between 0 and 100.`
            : `Tỷ lệ phân bổ thủ công cho ${code} phải từ 0 đến 100.`,
          { kind: t.kind, code, manualPct: rawPct },
        );
      }
      normalizedTargets.push({ kind: t.kind, code, id: t.id ?? null, basisDec: pctDec, manualPctDec: pctDec });
    } else {
      const rawBasis = t.basisAmount?.trim() ?? '0';
      if (!DECIMAL_RE.test(rawBasis)) {
        throw new CostingOverheadError(
          'NEGATIVE_BASIS',
          `Invalid basis amount for ${code}: ${rawBasis}`,
          { kind: t.kind, code, basisAmount: rawBasis },
        );
      }
      const basisDec = money(rawBasis);
      if (basisDec.isNegative()) {
        throw new CostingOverheadError(
          'NEGATIVE_BASIS',
          international
            ? `Allocation basis for ${code} cannot be negative (${canonical(basisDec)}). Use manual_pct to override.`
            : `Cơ sở phân bổ cho ${code} đang âm (${canonical(basisDec)}). Hãy chọn phương pháp tỷ lệ thủ công.`,
          { kind: t.kind, code, basisAmount: canonical(basisDec) },
        );
      }
      normalizedTargets.push({ kind: t.kind, code, id: t.id ?? null, basisDec, manualPctDec: null });
    }
  }

  normalizedTargets.sort((a, b) => {
    const kindCmp = a.kind.localeCompare(b.kind);
    if (kindCmp !== 0) return kindCmp;
    return a.code.localeCompare(b.code);
  });

  // 3. Validate weight sum / basis total
  let weightDenom = ZERO;
  for (const t of normalizedTargets) {
    weightDenom = weightDenom.plus(t.basisDec);
  }

  if (input.method === 'manual_pct') {
    if (!weightDenom.equals(ONE_HUNDRED)) {
      throw new CostingOverheadError(
        'MANUAL_PCT_SUM_INVALID',
        international
          ? `Manual allocation percentages must sum to exactly 100% (got ${canonical(weightDenom)}%).`
          : `Tổng tỷ lệ phân bổ thủ công phải bằng đúng 100% (hiện tại là ${canonical(weightDenom)}%).`,
        { sumPct: canonical(weightDenom) },
      );
    }
  } else if (weightDenom.lessThanOrEqualTo(0)) {
    throw new CostingOverheadError(
      'ZERO_ALLOCATION_BASIS',
      international
        ? `Total ${input.method === 'revenue_share' ? 'revenue' : 'direct cost'} basis is zero for period ${input.month}. Choose another method or enter manual percentages.`
        : `Tổng cơ sở ${input.method === 'revenue_share' ? 'doanh thu' : 'giá vốn trực tiếp'} trong tháng ${input.month} bằng 0. Hãy chọn phương pháp khác hoặc nhập tỷ lệ thủ công.`,
      { month: input.month, method: input.method },
    );
  }

  const weights = normalizedTargets.map((t) => t.basisDec);

  // 4. Allocate each source overhead account across targets with exact rounding
  const perTargetByAccount: Array<Array<{ accountCode: string; amount: string }>> = normalizedTargets.map(() => []);
  const perTargetTotal: DecimalNum[] = normalizedTargets.map(() => ZERO);
  const journalLines: CostingOverheadProposalLineOut[] = [];

  const throwTooManyLines = (count: number): never => {
    throw new CostingOverheadError(
      'TOO_MANY_LINES',
      international
        ? `Allocation generates ${count} journal lines, exceeding the ${JOURNAL_VOUCHER_MAX_LINES}-line voucher limit. Reduce target count or allocate with fewer pools.`
        : `Phiếu kế toán phân bổ có ${count} dòng, vượt giới hạn ${JOURNAL_VOUCHER_MAX_LINES} dòng. Hãy giảm số dự án nhận phân bổ.`,
      { lineCount: count, maxLines: JOURNAL_VOUCHER_MAX_LINES },
    );
  };

  if (activePools.length * 2 > JOURNAL_VOUCHER_MAX_LINES) {
    throwTooManyLines(activePools.length * 2);
  }

  for (const pool of activePools) {
    const shares = allocatePoolExact(pool.amount, weights, weightDenom, currency);
    journalLines.push({
      account: pool.accountCode,
      debit: '0',
      credit: canonical(pool.amount),
      memo: international
        ? `Clear unassigned overhead ${pool.accountCode} (${input.month})`
        : `Kết chuyển phân bổ chi phí chung ${pool.accountCode} (${input.month})`,
      costObject: null,
    });
    if (journalLines.length > JOURNAL_VOUCHER_MAX_LINES) throwTooManyLines(journalLines.length);

    for (let i = 0; i < normalizedTargets.length; i += 1) {
      const share = shares[i]!;
      const target = normalizedTargets[i]!;
      perTargetByAccount[i]!.push({ accountCode: pool.accountCode, amount: canonical(share) });
      perTargetTotal[i] = perTargetTotal[i]!.plus(share);
      if (share.greaterThan(0)) {
        if (journalLines.length + 1 > JOURNAL_VOUCHER_MAX_LINES) throwTooManyLines(journalLines.length + 1);
        const tag: CostObjectTag = {
          kind: target.kind,
          code: target.code,
          ...(target.id ? { id: target.id } : {}),
        };
        journalLines.push({
          account: pool.accountCode,
          debit: canonical(share),
          credit: '0',
          memo: international
            ? `Allocate overhead ${pool.accountCode} to ${target.code} (${input.month})`
            : `Phân bổ chi phí chung ${pool.accountCode} cho ${target.code} (${input.month})`,
          costObject: tag,
        });
      }
    }
  }

  let totalAllocatedDec = ZERO;
  for (const t of perTargetTotal) totalAllocatedDec = totalAllocatedDec.plus(t);
  const tieOutDiffDec = totalOverheadDec.minus(totalAllocatedDec);

  const sourceAccountsOut: CostingOverheadAccountPoolOut[] = activePools.map((p) => ({
    accountCode: p.accountCode,
    amount: canonical(p.amount),
  }));

  const digest = computeOverheadDigest({
    month: input.month,
    legalEntityId: input.legalEntityId,
    method: input.method,
    currency,
    sourceAccounts: sourceAccountsOut,
    targets: normalizedTargets.map((t) => ({
      kind: t.kind,
      code: t.code,
      id: t.id,
      basisAmount: canonical(t.basisDec),
      manualPct: t.manualPctDec ? canonical(t.manualPctDec) : null,
    })),
  });

  const idempotencyTag = costingOverheadKey(input.month, digest);
  const voucherDescription = buildOverheadVoucherDescription(
    input.month,
    input.method,
    idempotencyTag,
    input.regime,
    input.note,
  );

  const allocations: CostingOverheadAllocationLineOut[] = normalizedTargets.map((t, i) => ({
    costObjectKind: t.kind,
    costObjectCode: t.code,
    costObjectId: t.id,
    basisAmount: canonical(t.basisDec),
    weightPct:
      input.method === 'manual_pct'
        ? t.manualPctDec!.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
        : t.basisDec.times(ONE_HUNDRED).dividedBy(weightDenom).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    totalAllocated: canonical(perTargetTotal[i]!),
    byAccount: perTargetByAccount[i]!,
  }));

  return {
    month: input.month,
    from: input.from,
    to: input.to,
    postingDate: input.to,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    currency,
    minorUnits: units,
    method: input.method,
    periodLocked: input.periodLocked ?? false,
    lockedThrough: input.lockedThrough ?? null,
    idempotencyTag,
    digest,
    existingProposalId: input.existingProposalId ?? null,
    existingEntryId: input.existingEntryId ?? null,
    sourceAccounts: sourceAccountsOut,
    totalOverhead: canonical(totalOverheadDec),
    totalAllocated: canonical(totalAllocatedDec),
    tieOutDiff: canonical(tieOutDiffDec),
    reconciled: tieOutDiffDec.isZero(),
    totalBasis: canonical(weightDenom),
    allocations,
    journalLines,
    voucherDescription,
    lineCount: journalLines.length,
  };
}

export { costingOverheadPeriodPrefix };
