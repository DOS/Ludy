// SPDX-License-Identifier: AGPL-3.0-only
// Pure 3-way import VAT (TK 33312) and customs tax reconciliation engine.
// Enforces tenant/legal-entity/period scoping, domestic GNT subcode exclusion,
// strict decimal.js math, TT58 refusal, and #13707 no_data semantics (Refs #13836).
import {
  canonicalVnaccsDeclarationKey,
  type CustomsCt24aBasis,
  type CustomsDraftKind,
  type CustomsDraftVoucherPreview,
  type CustomsGntReceipt,
  type CustomsReconcileOut,
  type CustomsTieOutFinding,
  type CustomsTieOutRow,
  type CustomsTieOutStatus,
  type VnaccsDeclaration,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { vatPeriod } from './vat-return.ts';

export const DEFAULT_CUSTOMS_VAT_TOLERANCE_VND = '1000';

// Vietnamese State Budget economic subcodes (TT 324/2016/TT-BTC, amended by TT 93/2019/TT-BTC)
export const IMPORT_VAT_SUBCODES: ReadonlySet<string> = new Set(['1702']);
export const IMPORT_DUTY_SUBCODES: ReadonlySet<string> = new Set(['1901', '1902', '1903']);
export const IMPORT_SCT_SUBCODES: ReadonlySet<string> = new Set(['1751', '1752', '1753']);
export const IMPORT_ENV_TAX_SUBCODES: ReadonlySet<string> = new Set(['2021']);
export const DOMESTIC_ENV_TAX_SUBCODES: ReadonlySet<string> = new Set(['2001', '2002', '2003', '2004', '2005', '2006', '2007']);
export const DOMESTIC_VAT_SUBCODES: ReadonlySet<string> = new Set(['1701', '1703', '1704', '1705']);

export interface CustomsLedgerSnapshot {
  readonly tb33312PeriodCredit: string;
  readonly tb33312PeriodDebit: string;
  readonly tb33312ClosingNet: string;
  readonly tb1331PeriodDebit: string;
  readonly tb3333PeriodCredit: string;
  readonly tb3332PeriodCredit: string;
  readonly tb33381PeriodCredit: string;
  readonly tb33312DebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312TaggedDebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312UntaggedDebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312UntaggedDebit?: string | undefined;
}

export const ZERO_CUSTOMS_LEDGER_SNAPSHOT: CustomsLedgerSnapshot = {
  tb33312PeriodCredit: '0',
  tb33312PeriodDebit: '0',
  tb33312ClosingNet: '0',
  tb1331PeriodDebit: '0',
  tb3333PeriodCredit: '0',
  tb3332PeriodCredit: '0',
  tb33381PeriodCredit: '0',
};

export interface CustomsVat01AutoDefaults {
  readonly importedGoodsValue: string;
  readonly importedGoodsVat: string;
  readonly basis: CustomsCt24aBasis;
  readonly declarationCount: number;
}

export type CustomsTieOutErrorCode = 'UNSUPPORTED_REGIME' | 'TENANT_SCOPE_MISMATCH' | 'DUPLICATE_RECORD' | 'INVALID_INPUT';

export class CustomsTieOutError extends Error {
  readonly code: CustomsTieOutErrorCode;

  constructor(code: CustomsTieOutErrorCode, message: string) {
    super(message);
    this.name = 'CustomsTieOutError';
    this.code = code;
  }
}

function canonical(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

function roundVnd(value: DecimalValue): DecimalValue {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

function cmpCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertScope(
  expected: { orgId: string; legalEntityId?: string | undefined; period: string },
  actual: { orgId: string; legalEntityId?: string | undefined; period: string },
  label: string,
): void {
  if (actual.orgId !== expected.orgId) {
    throw new CustomsTieOutError('TENANT_SCOPE_MISMATCH', `${label} belongs to a different organization`);
  }
  if (expected.legalEntityId && actual.legalEntityId && actual.legalEntityId !== expected.legalEntityId) {
    throw new CustomsTieOutError('TENANT_SCOPE_MISMATCH', `${label} belongs to a different legal entity`);
  }
  if (actual.period !== expected.period) {
    throw new CustomsTieOutError('TENANT_SCOPE_MISMATCH', `${label} period ${actual.period} does not match ${expected.period}`);
  }
}

export type ClassifiedGntKind = 'import_vat' | 'import_duty' | 'sct' | 'env_tax' | 'domestic_excluded';

function customsGntReceiptKey(receipt: CustomsGntReceipt, kind: ClassifiedGntKind): string {
  // Collapse import VAT receipts (1702 or inferred from VAT + known declaration) into one bucket
  // so omitting budgetSubCode on a duplicate copy cannot bypass dedupe, while keeping distinct
  // non-VAT subcodes (e.g. 1901 vs 1902) separate.
  const bucket = kind === 'import_vat' ? 'kind:import_vat' : `sub:${receipt.budgetSubCode?.trim() ?? ''}`;
  return JSON.stringify([
    receipt.receiptNo.trim(),
    bucket,
    canonicalVnaccsDeclarationKey(receipt.declarationNo ?? ''),
  ]);
}

export function classifyCustomsGntReceipt(
  receipt: CustomsGntReceipt,
  knownImportDeclNos: ReadonlySet<string>,
): ClassifiedGntKind {
  const sub = receipt.budgetSubCode?.trim() ?? '';
  const subcodeKind: ClassifiedGntKind | null = IMPORT_VAT_SUBCODES.has(sub)
    ? 'import_vat'
    : IMPORT_DUTY_SUBCODES.has(sub)
      ? 'import_duty'
      : IMPORT_SCT_SUBCODES.has(sub)
        ? 'sct'
        : IMPORT_ENV_TAX_SUBCODES.has(sub)
          ? 'env_tax'
          : DOMESTIC_VAT_SUBCODES.has(sub) || DOMESTIC_ENV_TAX_SUBCODES.has(sub)
            ? 'domestic_excluded'
            : null;

  if (receipt.customsTaxKind) {
    const declaredKind: ClassifiedGntKind =
      receipt.customsTaxKind === 'import_vat' ||
      receipt.customsTaxKind === 'import_duty' ||
      receipt.customsTaxKind === 'sct' ||
      receipt.customsTaxKind === 'env_tax'
        ? receipt.customsTaxKind
        : 'domestic_excluded';
    // Refuse contradictory input when an import/customs kind disagrees with an explicit budget subcode
    // (including domestic-excluded subcodes like 1701 or 2001).
    if (declaredKind !== 'domestic_excluded' && subcodeKind !== null && subcodeKind !== declaredKind) {
      throw new CustomsTieOutError(
        'INVALID_INPUT',
        `GNT receipt "${receipt.receiptNo}" has contradictory budgetSubCode "${sub}" and customsTaxKind "${receipt.customsTaxKind}".`,
      );
    }
    return declaredKind;
  }

  if (subcodeKind !== null) return subcodeKind;

  if (
    receipt.taxType === 'VAT' &&
    receipt.declarationNo &&
    knownImportDeclNos.has(canonicalVnaccsDeclarationKey(receipt.declarationNo))
  ) {
    return 'import_vat';
  }
  return 'domestic_excluded';
}

export function sortCustomsGntReceipts(receipts: readonly CustomsGntReceipt[]): CustomsGntReceipt[] {
  return [...receipts].sort(
    (a, b) =>
      cmpCodeUnits(a.id, b.id) ||
      cmpCodeUnits(a.receiptNo, b.receiptNo) ||
      cmpCodeUnits(a.paymentDate, b.paymentDate) ||
      cmpCodeUnits(a.budgetSubCode ?? '', b.budgetSubCode ?? '') ||
      cmpCodeUnits(a.amount, b.amount) ||
      cmpCodeUnits(a.declarationNo ?? '', b.declarationNo ?? '') ||
      cmpCodeUnits(a.taxType, b.taxType) ||
      cmpCodeUnits(a.customsTaxKind ?? '', b.customsTaxKind ?? ''),
  );
}

/**
 * Computes verified deductible import VAT [24a] from import declarations and matched GNT 1702
 * receipts: declaration-linked receipts cap ONLY their referenced declaration (never spilling
 * excess onto unrelated declarations), and unlinked GNT 1702 receipts cover only remaining
 * unverified import VAT across the period.
 */
function computeVerifiedImportVat(
  importDecls: readonly VnaccsDeclaration[],
  gntVatByDecl: ReadonlyMap<string, DecimalValue>,
  gntVatUnlinked: DecimalValue,
): DecimalValue {
  let verifiedLinked = new Decimal(0);
  let remainingUnverified = new Decimal(0);
  for (const decl of importDecls) {
    const declVat = roundVnd(new Decimal(decl.importVatVnd));
    const key = canonicalVnaccsDeclarationKey(decl.declarationNo);
    const linked = roundVnd(gntVatByDecl.get(key) ?? new Decimal(0));
    const covered = Decimal.min(declVat, linked);
    verifiedLinked = verifiedLinked.plus(covered);
    remainingUnverified = remainingUnverified.plus(declVat.minus(covered));
  }
  return verifiedLinked.plus(Decimal.min(remainingUnverified, roundVnd(gntVatUnlinked)));
}

/**
 * Computes conservative 01/GTGT [23a]/[24a] auto-defaults from period-scoped import declarations
 * and optional GNT 1702 payment receipts. When GNT receipts are present, [24a] is capped at
 * min(vnaccsImportVatVnd, gntImportVatPaidVnd) so unpaid import VAT is never over-claimed.
 * Returns undefined when no import declarations exist in scope (#13707 no_data parity).
 */
export function computeCustomsVat01Defaults(params: {
  readonly orgId: string;
  readonly legalEntityId?: string | undefined;
  readonly period: string;
  readonly declarations: readonly VnaccsDeclaration[];
  readonly gntReceipts?: readonly CustomsGntReceipt[] | undefined;
}): CustomsVat01AutoDefaults | undefined {
  const periodInfo = vatPeriod(params.period);
  let count = 0;
  let ct23a = new Decimal(0);
  let declVat = new Decimal(0);
  const importDecls: VnaccsDeclaration[] = [];
  const knownDeclNos = new Set<string>();
  const seenDeclNos = new Set<string>();

  for (const decl of params.declarations) {
    assertScope(params, decl, `Declaration ${decl.declarationNo}`);
    const declKey = canonicalVnaccsDeclarationKey(decl.declarationNo);
    if (seenDeclNos.has(declKey)) {
      throw new CustomsTieOutError(
        'DUPLICATE_RECORD',
        `Duplicate or amended declarationNo "${decl.declarationNo.trim()}" (base key "${declKey}") in period ${params.period}`,
      );
    }
    seenDeclNos.add(declKey);
    if (decl.direction !== 'import') continue;
    if (decl.clearanceDate < periodInfo.from || decl.clearanceDate > periodInfo.to) continue;
    count += 1;
    importDecls.push(decl);
    knownDeclNos.add(declKey);
    ct23a = ct23a
      .plus(decl.cifVnd)
      .plus(decl.importDutyVnd)
      .plus(decl.sctVnd)
      .plus(decl.envTaxVnd);
    declVat = declVat.plus(decl.importVatVnd);
  }

  if (count === 0) return undefined;

  if (params.gntReceipts !== undefined) {
    const gntVatByDecl = new Map<string, DecimalValue>();
    let gntVatUnlinked = new Decimal(0);
    let sawMatchedImportVatReceipt = false;
    const seenReceiptNos = new Set<string>();
    for (const receipt of params.gntReceipts) {
      assertScope(params, receipt, `GNT receipt ${receipt.receiptNo}`);
      const kind = classifyCustomsGntReceipt(receipt, knownDeclNos);
      const receiptKey = customsGntReceiptKey(receipt, kind);
      if (seenReceiptNos.has(receiptKey)) {
        throw new CustomsTieOutError('DUPLICATE_RECORD', `Duplicate GNT receipt "${receipt.receiptNo}" for subcode "${receipt.budgetSubCode ?? ''}"`);
      }
      seenReceiptNos.add(receiptKey);
      if (receipt.paymentDate < periodInfo.from || receipt.paymentDate > periodInfo.to) continue;
      if (kind === 'import_vat') {
        if (receipt.declarationNo) {
          const rKey = canonicalVnaccsDeclarationKey(receipt.declarationNo);
          if (!knownDeclNos.has(rKey)) continue;
          gntVatByDecl.set(rKey, (gntVatByDecl.get(rKey) ?? new Decimal(0)).plus(receipt.amount));
        } else {
          gntVatUnlinked = gntVatUnlinked.plus(receipt.amount);
        }
        sawMatchedImportVatReceipt = true;
      }
    }
    if (sawMatchedImportVatReceipt) {
      return {
        importedGoodsValue: canonical(roundVnd(ct23a)),
        importedGoodsVat: canonical(computeVerifiedImportVat(importDecls, gntVatByDecl, gntVatUnlinked)),
        basis: 'gnt_verified_min',
        declarationCount: count,
      };
    }
  }

  return {
    importedGoodsValue: canonical(roundVnd(ct23a)),
    importedGoodsVat: canonical(roundVnd(declVat)),
    basis: 'declarations_only',
    declarationCount: count,
  };
}

export function collectMatchedGntVatByDate(params: {
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly declarations: readonly VnaccsDeclaration[];
  readonly gntReceipts: readonly CustomsGntReceipt[];
}): Map<string, DecimalValue> {
  const knownImportDeclNos = new Set(
    params.declarations
      .filter((d) => d.direction === 'import' && d.clearanceDate >= params.periodFrom && d.clearanceDate <= params.periodTo)
      .map((d) => canonicalVnaccsDeclarationKey(d.declarationNo)),
  );
  const byDate = new Map<string, DecimalValue>();
  for (const receipt of params.gntReceipts) {
    if (receipt.paymentDate < params.periodFrom || receipt.paymentDate > params.periodTo) continue;
    if (classifyCustomsGntReceipt(receipt, knownImportDeclNos) !== 'import_vat') continue;
    if (receipt.declarationNo && !knownImportDeclNos.has(canonicalVnaccsDeclarationKey(receipt.declarationNo))) continue;
    byDate.set(receipt.paymentDate, (byDate.get(receipt.paymentDate) ?? new Decimal(0)).plus(receipt.amount));
  }
  return byDate;
}

/**
 * Matches posted period Dr 33312 debits to GNT 1702 receipt dates:
 * - Debits tagged `[CUSTOMS:GNT1702:<period>:<date>]` offset ONLY their matching receipt date
 *   and are never shifted FIFO onto a different date (preventing understated drafts after reload).
 * - Untagged debits match by exact date first, then any remaining unmatched untagged period
 *   debits are allocated FIFO across remaining receipt dates so a manual payment booked on a
 *   different bank-statement date is never drafted twice.
 */
export function allocateCustomsPaymentDrafts(params: {
  readonly matchedVatByDate: ReadonlyMap<string, DecimalValue>;
  readonly tb33312PeriodDebit: string;
  readonly tb33312DebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312TaggedDebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312UntaggedDebitByDate?: Readonly<Record<string, string>> | undefined;
  readonly tb33312UntaggedDebit?: string | undefined;
}): Array<{ date: string; amount: string }> {
  const sortedDates = [...params.matchedVatByDate.keys()].sort(cmpCodeUnits);
  if (sortedDates.length === 0) return [];

  const remainingByDate = new Map<string, DecimalValue>();
  let leftoverPeriodDebit = new Decimal(0);

  if (params.tb33312TaggedDebitByDate !== undefined || params.tb33312UntaggedDebit !== undefined) {
    const taggedMap = params.tb33312TaggedDebitByDate ?? {};
    const untaggedMap = params.tb33312UntaggedDebitByDate ?? {};
    let matchedUntaggedSum = new Decimal(0);
    for (const date of sortedDates) {
      const dayTotal = roundVnd(params.matchedVatByDate.get(date)!);
      const dayTagged = Decimal.max(0, new Decimal(taggedMap[date] ?? '0'));
      const afterTagged = Decimal.max(0, dayTotal.minus(dayTagged));
      const dayUntagged = Decimal.max(0, new Decimal(untaggedMap[date] ?? '0'));
      const appliedUntagged = Decimal.min(afterTagged, dayUntagged);
      remainingByDate.set(date, afterTagged.minus(appliedUntagged));
      matchedUntaggedSum = matchedUntaggedSum.plus(appliedUntagged);
    }
    leftoverPeriodDebit = Decimal.max(
      0,
      new Decimal(params.tb33312UntaggedDebit ?? '0').minus(matchedUntaggedSum),
    );
  } else if (params.tb33312DebitByDate) {
    let matchedDebitTotal = new Decimal(0);
    for (const date of sortedDates) {
      const dayTotal = roundVnd(params.matchedVatByDate.get(date)!);
      const dayPosted = Decimal.max(0, new Decimal(params.tb33312DebitByDate[date] ?? '0'));
      const applied = Decimal.min(dayTotal, dayPosted);
      remainingByDate.set(date, dayTotal.minus(applied));
      matchedDebitTotal = matchedDebitTotal.plus(applied);
    }
    leftoverPeriodDebit = Decimal.max(0, new Decimal(params.tb33312PeriodDebit).minus(matchedDebitTotal));
  } else {
    for (const date of sortedDates) {
      remainingByDate.set(date, roundVnd(params.matchedVatByDate.get(date)!));
    }
    leftoverPeriodDebit = Decimal.max(0, new Decimal(params.tb33312PeriodDebit));
  }

  const out: Array<{ date: string; amount: string }> = [];
  for (const date of sortedDates) {
    let dayRem = remainingByDate.get(date)!;
    if (leftoverPeriodDebit.greaterThan(0) && dayRem.greaterThan(0)) {
      const applied = Decimal.min(dayRem, leftoverPeriodDebit);
      dayRem = dayRem.minus(applied);
      leftoverPeriodDebit = leftoverPeriodDebit.minus(applied);
    }
    if (dayRem.greaterThan(0)) {
      out.push({ date, amount: canonical(dayRem) });
    }
  }
  return out;
}

export function buildCustomsDraftVouchers(params: {
  readonly period: string;
  readonly entryDate: string;
  readonly paymentEntryDate?: string | undefined;
  readonly paymentDrafts?: readonly { readonly date: string; readonly amount: string }[] | undefined;
  readonly regime?: string | undefined;
  readonly vnaccsImportVatVnd: string;
  readonly vnaccsImportDutyVnd: string;
  readonly gntImportVatPaidVnd: string;
  readonly bankAccountCode?: string | undefined;
  readonly inventoryAccountCode?: string | undefined;
}): CustomsDraftVoucherPreview[] {
  const defaultBank = params.regime?.toLowerCase() === 'tt99' ? '112' : '1121';
  const bankAcc = params.bankAccountCode ?? defaultBank;
  const invAcc = params.inventoryAccountCode ?? '156';
  const drafts: CustomsDraftVoucherPreview[] = [];

  const importVat = roundVnd(new Decimal(params.vnaccsImportVatVnd));
  if (importVat.greaterThan(0)) {
    const amt = canonical(importVat);
    drafts.push({
      kind: 'import_vat_accrual',
      date: params.entryDate,
      description: `VNACCS import VAT accrual (${params.period}) [CUSTOMS:33312:${params.period}]`,
      total: amt,
      lines: [
        { account: '1331', debit: amt, credit: '0', memo: 'Import VAT deductible (pending GNT check)' },
        { account: '33312', debit: '0', credit: amt, memo: 'Import VAT payable per VNACCS declarations' },
      ],
    });
  }

  if (params.paymentDrafts !== undefined && params.paymentDrafts.length > 0) {
    for (const pay of params.paymentDrafts) {
      const dayVat = roundVnd(new Decimal(pay.amount));
      if (!dayVat.greaterThan(0)) continue;
      const amt = canonical(dayVat);
      drafts.push({
        kind: 'import_vat_payment',
        date: pay.date,
        description: `GNT 1702 import VAT payment (${params.period}, ${pay.date}) [CUSTOMS:GNT1702:${params.period}:${pay.date}]`,
        total: amt,
        lines: [
          { account: '33312', debit: amt, credit: '0', memo: 'Settle import VAT liability (GNT 1702)' },
          { account: bankAcc, debit: '0', credit: amt, memo: 'State Treasury payment from bank account' },
        ],
      });
    }
  } else {
    const paidVat = roundVnd(new Decimal(params.gntImportVatPaidVnd));
    if (paidVat.greaterThan(0)) {
      const amt = canonical(paidVat);
      const payDate = params.paymentEntryDate ?? params.entryDate;
      const dateSuffix = params.paymentEntryDate ? `:${params.paymentEntryDate}` : '';
      drafts.push({
        kind: 'import_vat_payment',
        date: payDate,
        description: `GNT 1702 import VAT payment (${params.period}${params.paymentEntryDate ? `, ${params.paymentEntryDate}` : ''}) [CUSTOMS:GNT1702:${params.period}${dateSuffix}]`,
        total: amt,
        lines: [
          { account: '33312', debit: amt, credit: '0', memo: 'Settle import VAT liability (GNT 1702)' },
          { account: bankAcc, debit: '0', credit: amt, memo: 'State Treasury payment from bank account' },
        ],
      });
    }
  }

  const duty = roundVnd(new Decimal(params.vnaccsImportDutyVnd));
  if (duty.greaterThan(0)) {
    const amt = canonical(duty);
    drafts.push({
      kind: 'import_duty_accrual',
      date: params.entryDate,
      description: `VNACCS import duty accrual (${params.period}) [CUSTOMS:3333:${params.period}]`,
      total: amt,
      lines: [
        { account: invAcc, debit: amt, credit: '0', memo: 'Import duty capitalized into inventory cost' },
        { account: '3333', debit: '0', credit: amt, memo: 'Import duty payable per VNACCS declarations' },
      ],
    });
  }

  return drafts;
}

export function reconcileCustomsImportVat(input: {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly period: string;
  readonly regime: string;
  readonly declarations: readonly VnaccsDeclaration[];
  readonly gntReceipts?: readonly CustomsGntReceipt[] | undefined;
  readonly ledger: CustomsLedgerSnapshot;
  readonly hasLedgerActivity: boolean;
  readonly htkkCt23a?: string | undefined;
  readonly htkkCt24a?: string | undefined;
  readonly toleranceVnd?: string | undefined;
}): CustomsReconcileOut {
  const normalizedRegime = input.regime.toLowerCase();
  if (normalizedRegime !== 'tt133' && normalizedRegime !== 'tt99') {
    throw new CustomsTieOutError(
      'UNSUPPORTED_REGIME',
      `Customs import VAT (TK 33312) tie-out supports TT133 and TT99 only (got "${input.regime}").`,
    );
  }

  const periodInfo = vatPeriod(input.period);
  const tolerance = new Decimal(input.toleranceVnd ?? DEFAULT_CUSTOMS_VAT_TOLERANCE_VND);

  const importDecls: VnaccsDeclaration[] = [];
  const seenDeclNos = new Set<string>();
  let excludedExportCount = 0;
  for (const decl of input.declarations) {
    assertScope(input, decl, `Declaration ${decl.declarationNo}`);
    const declKey = canonicalVnaccsDeclarationKey(decl.declarationNo);
    if (seenDeclNos.has(declKey)) {
      throw new CustomsTieOutError(
        'DUPLICATE_RECORD',
        `Duplicate or amended declarationNo "${decl.declarationNo.trim()}" (base key "${declKey}") in period ${input.period}`,
      );
    }
    seenDeclNos.add(declKey);
    if (decl.clearanceDate < periodInfo.from || decl.clearanceDate > periodInfo.to) continue;
    if (decl.direction === 'import') importDecls.push(decl);
    else excludedExportCount += 1;
  }

  const knownImportDeclNos = new Set(importDecls.map((d) => canonicalVnaccsDeclarationKey(d.declarationNo)));
  let gntVat = new Decimal(0);
  let gntDuty = new Decimal(0);
  let gntSct = new Decimal(0);
  let gntEnv = new Decimal(0);
  let excludedDomesticGntCount = 0;
  let excludedOutOfPeriodGntCount = 0;
  let hasGntImportVatReceipt = false;
  let hasAnyRelevantGnt = false;
  const unmatchedLinkedReceipts: CustomsGntReceipt[] = [];
  const matchedVatByDate = new Map<string, DecimalValue>();
  const gntVatByDecl = new Map<string, DecimalValue>();
  let gntVatUnlinked = new Decimal(0);
  const seenReceiptNos = new Set<string>();

  if (input.gntReceipts !== undefined) {
    for (const receipt of sortCustomsGntReceipts(input.gntReceipts)) {
      assertScope(input, receipt, `GNT receipt ${receipt.receiptNo}`);
      const kind = classifyCustomsGntReceipt(receipt, knownImportDeclNos);
      const receiptKey = customsGntReceiptKey(receipt, kind);
      if (seenReceiptNos.has(receiptKey)) {
        throw new CustomsTieOutError('DUPLICATE_RECORD', `Duplicate GNT receipt "${receipt.receiptNo}" for subcode "${receipt.budgetSubCode ?? ''}"`);
      }
      seenReceiptNos.add(receiptKey);
      if (receipt.paymentDate < periodInfo.from || receipt.paymentDate > periodInfo.to) {
        if (kind === 'import_vat') excludedOutOfPeriodGntCount += 1;
        continue;
      }
      if (kind === 'domestic_excluded') {
        excludedDomesticGntCount += 1;
        continue;
      }
      hasAnyRelevantGnt = true;
      if (kind === 'import_vat') {
        if (receipt.declarationNo) {
          const rKey = canonicalVnaccsDeclarationKey(receipt.declarationNo);
          if (!knownImportDeclNos.has(rKey)) {
            unmatchedLinkedReceipts.push(receipt);
            continue;
          }
          gntVatByDecl.set(rKey, (gntVatByDecl.get(rKey) ?? new Decimal(0)).plus(receipt.amount));
        } else {
          gntVatUnlinked = gntVatUnlinked.plus(receipt.amount);
        }
        hasGntImportVatReceipt = true;
        matchedVatByDate.set(receipt.paymentDate, (matchedVatByDate.get(receipt.paymentDate) ?? new Decimal(0)).plus(receipt.amount));
        gntVat = gntVat.plus(receipt.amount);
      } else if (kind === 'import_duty') {
        gntDuty = gntDuty.plus(receipt.amount);
      } else if (kind === 'sct') {
        gntSct = gntSct.plus(receipt.amount);
      } else if (kind === 'env_tax') {
        gntEnv = gntEnv.plus(receipt.amount);
      }
    }
  }

  let vnaccsCif = new Decimal(0);
  let vnaccsDuty = new Decimal(0);
  let vnaccsSct = new Decimal(0);
  let vnaccsEnv = new Decimal(0);
  let vnaccsVat = new Decimal(0);
  for (const d of importDecls) {
    vnaccsCif = vnaccsCif.plus(d.cifVnd);
    vnaccsDuty = vnaccsDuty.plus(d.importDutyVnd);
    vnaccsSct = vnaccsSct.plus(d.sctVnd);
    vnaccsEnv = vnaccsEnv.plus(d.envTaxVnd);
    vnaccsVat = vnaccsVat.plus(d.importVatVnd);
  }

  const hasDeclarations = importDecls.length > 0;
  const hasGntReceipts = input.gntReceipts !== undefined && hasGntImportVatReceipt;
  const hasTrialBalance = input.hasLedgerActivity;
  const hasHtkkReturn = input.htkkCt23a !== undefined || input.htkkCt24a !== undefined;
  const hasData = hasDeclarations || hasAnyRelevantGnt || unmatchedLinkedReceipts.length > 0 || hasTrialBalance || hasHtkkReturn;

  const ct23aComputed = canonical(roundVnd(vnaccsCif.plus(vnaccsDuty).plus(vnaccsSct).plus(vnaccsEnv)));
  let ct24aBasis: CustomsCt24aBasis = 'none';
  let ct24aComputed = '0';
  if (hasDeclarations) {
    if (hasGntReceipts) {
      ct24aBasis = 'gnt_verified_min';
      ct24aComputed = canonical(computeVerifiedImportVat(importDecls, gntVatByDecl, gntVatUnlinked));
    } else {
      ct24aBasis = 'declarations_only';
      ct24aComputed = canonical(roundVnd(vnaccsVat));
    }
  }

  const rows: CustomsTieOutRow[] = [];
  const findings: CustomsTieOutFinding[] = [];

  if (!hasData) {
    return {
      period: input.period,
      legalEntityId: input.legalEntityId,
      regime: input.regime,
      hasData: false,
      status: 'no_data',
      passed: false,
      hasMissingSource: false,
      sourcesPresent: {
        declarations: false,
        gntReceipts: false,
        trialBalance: false,
        htkkReturn: false,
      },
      counts: { high: 0, medium: 0, low: 0, missingSource: 0, total: 0 },
      rows: [],
      vat01GtgtSummary: {
        ct23aComputed: '0',
        ct24aComputed: '0',
        ct24aBasis: 'none',
      },
      totals: {
        importDeclarationCount: 0,
        excludedExportCount,
        excludedDomesticGntCount,
        vnaccsCifVnd: '0',
        vnaccsImportDutyVnd: '0',
        vnaccsSctVnd: '0',
        vnaccsEnvTaxVnd: '0',
        vnaccsImportVatVnd: '0',
        gntImportVatPaidVnd: '0',
        gntImportDutyPaidVnd: '0',
        gntSctPaidVnd: '0',
        gntEnvTaxPaidVnd: '0',
        tb33312PeriodCredit: '0',
        tb33312PeriodDebit: '0',
        tb33312ClosingNet: '0',
        tb1331PeriodDebit: '0',
        tb3333PeriodCredit: '0',
        tb3332PeriodCredit: '0',
        tb33381PeriodCredit: '0',
      },
      findings: [],
      draftVouchers: [],
    };
  }

  const tb33312Credit = new Decimal(input.ledger.tb33312PeriodCredit);
  const tb33312Debit = new Decimal(input.ledger.tb33312PeriodDebit);
  const tb33312Closing = new Decimal(input.ledger.tb33312ClosingNet);
  const tb1331Debit = new Decimal(input.ledger.tb1331PeriodDebit);
  const tb3333Credit = new Decimal(input.ledger.tb3333PeriodCredit);
  const tb3332Credit = new Decimal(input.ledger.tb3332PeriodCredit);
  const tb33381Credit = new Decimal(input.ledger.tb33381PeriodCredit);

  if (!hasDeclarations) {
    rows.push({
      key: 'missing_customs_declarations',
      checkCode: 'missing_source',
      accountCode: '33312',
      labelVi: 'Tờ khai hải quan VNACCS nhập khẩu',
      labelEn: 'VNACCS import customs declarations',
      status: 'missing_source',
    });
    findings.push({
      id: `customs-missing-decl-${input.period}`,
      pair: 'missing_source',
      checkCode: 'missing_source',
      ruleCode: 'MISSING_CUSTOMS_DECLARATIONS',
      severity: 'high',
      status: 'missing_source',
      missingSourceType: 'customs_declarations',
      accountCode: '33312',
      titleVi: 'Thiếu tờ khai hải quan VNACCS trong kỳ',
      titleEn: 'Missing VNACCS import declarations in period',
      descriptionVi: `Chưa có tờ khai hải quan nhập khẩu VNACCS cho kỳ ${input.period} để đối chiếu thuế GTGT hàng nhập khẩu TK 33312.`,
      descriptionEn: `No VNACCS import customs declarations staged for ${input.period} to reconcile TK 33312 import VAT.`,
    });
  }

  if (!hasGntReceipts) {
    rows.push({
      key: 'missing_gnt_nsnn',
      checkCode: 'missing_source',
      accountCode: '33312',
      labelVi: 'Giấy nộp tiền NSNN (tiểu mục 1702)',
      labelEn: 'State Treasury GNT receipts (subcode 1702)',
      status: 'missing_source',
    });
    findings.push({
      id: `customs-missing-gnt-${input.period}`,
      pair: 'missing_source',
      checkCode: 'missing_source',
      ruleCode: 'MISSING_GNT_NSNN_RECEIPTS',
      severity: 'high',
      status: 'missing_source',
      missingSourceType: 'gnt_nsnn_receipts',
      accountCode: '33312',
      titleVi: 'Thiếu chứng từ GNT NSNN tiểu mục 1702',
      titleEn: 'Missing GNT 1702 import VAT payment receipts',
      descriptionVi: 'Chưa có giấy nộp tiền vào NSNN (tiểu mục 1702) để xác minh thuế GTGT nhập khẩu đủ điều kiện khấu trừ [24a].',
      descriptionEn: 'Missing State Treasury GNT receipts (subcode 1702) required to verify deductible import VAT [24a].',
    });
  }

  if (excludedOutOfPeriodGntCount > 0) {
    findings.push({
      id: `customs-gnt-out-of-period-${input.period}`,
      pair: 'customs_vs_gnt',
      checkCode: 'customs_vat_gnt_tieout',
      ruleCode: 'CUSTOMS_GNT_OUT_OF_PERIOD',
      severity: 'medium',
      status: 'flagged',
      accountCode: '33312',
      titleVi: 'Có chứng từ GNT 1702 ngày nộp nằm ngoài kỳ đối chiếu',
      titleEn: 'GNT 1702 receipt(s) have payment dates outside this period',
      descriptionVi: `Đã bỏ qua ${excludedOutOfPeriodGntCount} chứng từ GNT 1702 có ngày nộp ngoài kỳ ${input.period}; [24a] chưa được xác minh từ các chứng từ đó.`,
      descriptionEn: `Skipped ${excludedOutOfPeriodGntCount} GNT 1702 receipt(s) with payment dates outside ${input.period}; [24a] is not verified by them.`,
    });
  }

  if (!hasTrialBalance) {
    rows.push({
      key: 'missing_trial_balance',
      checkCode: 'missing_source',
      accountCode: '33312',
      labelVi: 'Số phát sinh sổ cái TK 33312 / 1331',
      labelEn: 'Ledger turnover for TK 33312 / 1331',
      status: 'missing_source',
    });
    findings.push({
      id: `customs-missing-tb-${input.period}`,
      pair: 'missing_source',
      checkCode: 'missing_source',
      ruleCode: 'MISSING_TRIAL_BALANCE',
      severity: 'high',
      status: 'missing_source',
      missingSourceType: 'trial_balance',
      accountCode: '33312',
      titleVi: 'Chưa có phát sinh sổ cái TK 33312 / 1331 trong kỳ',
      titleEn: 'No ledger activity on TK 33312 / 1331 in period',
      descriptionVi: 'Sổ cái chưa có bút toán phát sinh trên các tài khoản thuế nhập khẩu (33312, 3333, 3332, 33381, 1331) trong kỳ này.',
      descriptionEn: 'The general ledger has no posted activity on import tax accounts (33312, 3333, 3332, 33381, 1331) in this period.',
    });
  }

  const pushCheck = (entry: {
    key: string;
    pair: 'customs_vs_gnt' | 'customs_vs_tb' | 'gnt_vs_tb' | 'customs_vs_htkk';
    accountCode: string;
    labelVi: string;
    labelEn: string;
    ruleCode: string;
    expected: DecimalValue;
    actual: DecimalValue;
    titleVi: string;
    titleEn: string;
    descriptionVi: (diffStr: string) => string;
    descriptionEn: (diffStr: string) => string;
    severity?: 'high' | 'medium';
  }) => {
    const diff = entry.actual.minus(entry.expected);
    const overTol = diff.abs().greaterThan(tolerance);
    const diffStr = canonical(diff);
    rows.push({
      key: entry.key,
      checkCode: entry.key,
      accountCode: entry.accountCode,
      labelVi: entry.labelVi,
      labelEn: entry.labelEn,
      expectedAmount: canonical(entry.expected),
      actualAmount: canonical(entry.actual),
      differenceAmount: diffStr,
      status: overTol ? 'fail' : 'pass',
    });
    if (overTol) {
      findings.push({
        id: `${entry.key}-${input.period}`,
        pair: entry.pair,
        checkCode: entry.key,
        ruleCode: entry.ruleCode,
        severity: entry.severity ?? 'high',
        status: 'flagged',
        accountCode: entry.accountCode,
        titleVi: entry.titleVi,
        titleEn: entry.titleEn,
        descriptionVi: entry.descriptionVi(diffStr),
        descriptionEn: entry.descriptionEn(diffStr),
        expectedAmount: canonical(entry.expected),
        actualAmount: canonical(entry.actual),
        differenceAmount: diffStr,
      });
    }
  };

  if (hasDeclarations && hasGntReceipts) {
    pushCheck({
      key: 'customs_vat_gnt_tieout',
      pair: 'customs_vs_gnt',
      accountCode: '33312',
      labelVi: 'GTGT NK trên VNACCS so với GNT NSNN (1702)',
      labelEn: 'VNACCS import VAT vs GNT NSNN (1702)',
      ruleCode: 'CUSTOMS_VAT_GNT_MISMATCH',
      expected: vnaccsVat,
      actual: gntVat,
      titleVi: 'Chênh lệch thuế GTGT nhập khẩu giữa VNACCS và GNT NSNN',
      titleEn: 'Import VAT mismatch between VNACCS and GNT 1702',
      descriptionVi: (d) => `Tổng GTGT NK VNACCS (${canonical(vnaccsVat)} đ) khác số đã nộp GNT 1702 (${canonical(gntVat)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `VNACCS import VAT (${canonical(vnaccsVat)} VND) differs from GNT 1702 paid (${canonical(gntVat)} VND) by ${d} VND.`,
    });
  }

  if (hasDeclarations && unmatchedLinkedReceipts.length > 0) {
    const unmatchedTotal = unmatchedLinkedReceipts.reduce<DecimalValue>((s, r) => s.plus(r.amount), new Decimal(0));
    const refs = unmatchedLinkedReceipts.map((r) => `${r.receiptNo}->${r.declarationNo}`).join(', ');
    findings.push({
      id: `customs-gnt-unmatched-decl-${input.period}`,
      pair: 'customs_vs_gnt',
      checkCode: 'customs_vat_gnt_tieout',
      ruleCode: 'CUSTOMS_VAT_GNT_UNMATCHED_DECLARATION',
      severity: 'high',
      status: 'flagged',
      accountCode: '33312',
      titleVi: 'GNT NSNN tham chiếu tờ khai không có trong kỳ',
      titleEn: 'GNT receipt references unknown declaration in period',
      descriptionVi: `Các GNT (${refs}) tổng ${canonical(unmatchedTotal)} đ tham chiếu số tờ khai không tồn tại trong kỳ ${input.period}.`,
      descriptionEn: `GNT receipts (${refs}) totaling ${canonical(unmatchedTotal)} VND reference declarations not found in ${input.period}.`,
      expectedAmount: '0',
      actualAmount: canonical(unmatchedTotal),
      differenceAmount: canonical(unmatchedTotal),
    });
  }

  if (hasDeclarations && hasTrialBalance) {
    pushCheck({
      key: 'customs_vat_tb_33312_credit',
      pair: 'customs_vs_tb',
      accountCode: '33312',
      labelVi: 'GTGT NK VNACCS so với Phát sinh Có TK 33312',
      labelEn: 'VNACCS import VAT vs TK 33312 credit turnover',
      ruleCode: 'CUSTOMS_VAT_TB_33312_CREDIT_MISMATCH',
      expected: vnaccsVat,
      actual: tb33312Credit,
      titleVi: 'Chênh lệch GTGT NK VNACCS và Phát sinh Có TK 33312',
      titleEn: 'VNACCS import VAT vs TK 33312 credit mismatch',
      descriptionVi: (d) => `Phát sinh Có TK 33312 (${canonical(tb33312Credit)} đ) khác GTGT NK VNACCS (${canonical(vnaccsVat)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `TK 33312 credit (${canonical(tb33312Credit)} VND) differs from VNACCS import VAT (${canonical(vnaccsVat)} VND) by ${d} VND.`,
    });
  }

  if (hasGntReceipts && hasTrialBalance) {
    pushCheck({
      key: 'customs_vat_tb_33312_debit',
      pair: 'gnt_vs_tb',
      accountCode: '33312',
      labelVi: 'GNT NSNN (1702) so với Phát sinh Nợ TK 33312',
      labelEn: 'GNT NSNN (1702) vs TK 33312 debit turnover',
      ruleCode: 'CUSTOMS_VAT_TB_33312_DEBIT_MISMATCH',
      expected: gntVat,
      actual: tb33312Debit,
      titleVi: 'Chênh lệch GNT NSNN (1702) và Phát sinh Nợ TK 33312',
      titleEn: 'GNT 1702 vs TK 33312 debit mismatch',
      descriptionVi: (d) => `Phát sinh Nợ TK 33312 (${canonical(tb33312Debit)} đ) khác GNT 1702 (${canonical(gntVat)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `TK 33312 debit (${canonical(tb33312Debit)} VND) differs from GNT 1702 (${canonical(gntVat)} VND) by ${d} VND.`,
    });
  }

  if (hasDeclarations && hasTrialBalance && vnaccsDuty.greaterThan(0)) {
    pushCheck({
      key: 'customs_duty_3333_tieout',
      pair: 'customs_vs_tb',
      accountCode: '3333',
      labelVi: 'Thuế NK VNACCS so với Phát sinh Có TK 3333',
      labelEn: 'VNACCS import duty vs TK 3333 credit turnover',
      ruleCode: 'CUSTOMS_DUTY_3333_MISMATCH',
      expected: vnaccsDuty,
      actual: tb3333Credit,
      titleVi: 'Chênh lệch thuế nhập khẩu và Phát sinh Có TK 3333',
      titleEn: 'Import duty mismatch against TK 3333 credit',
      descriptionVi: (d) => `Phát sinh Có TK 3333 (${canonical(tb3333Credit)} đ) khác thuế NK VNACCS (${canonical(vnaccsDuty)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `TK 3333 credit (${canonical(tb3333Credit)} VND) differs from VNACCS import duty (${canonical(vnaccsDuty)} VND) by ${d} VND.`,
    });
    if (excludedExportCount > 0 && tb3333Credit.greaterThan(0)) {
      findings.push({
        id: `customs-3333-export-note-${input.period}`,
        pair: 'customs_vs_tb',
        checkCode: 'customs_duty_3333_tieout',
        ruleCode: 'CUSTOMS_DUTY_3333_MAY_INCLUDE_EXPORT_DUTY',
        severity: 'medium',
        status: 'flagged',
        accountCode: '3333',
        titleVi: 'TK 3333 có thể bao gồm thuế xuất khẩu trong kỳ',
        titleEn: 'TK 3333 credit may include export duty in this period',
        descriptionVi: `Kỳ ${input.period} có ${excludedExportCount} tờ khai xuất khẩu; hãy kiểm tra phát sinh Có TK 3333 trước khi đối trừ thuế nhập khẩu.`,
        descriptionEn: `Period ${input.period} has ${excludedExportCount} export declaration(s); verify TK 3333 credit excludes export duty before netting import duty.`,
      });
    }
  }

  if (hasDeclarations && hasTrialBalance && vnaccsSct.greaterThan(0)) {
    pushCheck({
      key: 'customs_sct_3332_tieout',
      pair: 'customs_vs_tb',
      accountCode: '3332',
      labelVi: 'Thuế TTĐB hàng NK so với Phát sinh Có TK 3332',
      labelEn: 'VNACCS import SCT vs TK 3332 credit turnover',
      ruleCode: 'CUSTOMS_SCT_3332_MISMATCH',
      expected: vnaccsSct,
      actual: tb3332Credit,
      titleVi: 'Chênh lệch thuế TTĐB hàng nhập khẩu và TK 3332',
      titleEn: 'Import SCT mismatch against TK 3332 credit',
      descriptionVi: (d) => `Phát sinh Có TK 3332 (${canonical(tb3332Credit)} đ) khác thuế TTĐB VNACCS (${canonical(vnaccsSct)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `TK 3332 credit (${canonical(tb3332Credit)} VND) differs from VNACCS import SCT (${canonical(vnaccsSct)} VND) by ${d} VND.`,
    });
  }

  if (hasDeclarations && hasTrialBalance && vnaccsEnv.greaterThan(0)) {
    pushCheck({
      key: 'customs_env_33381_tieout',
      pair: 'customs_vs_tb',
      accountCode: '33381',
      labelVi: 'Thuế BVMT hàng NK so với Phát sinh Có TK 33381',
      labelEn: 'VNACCS import env tax vs TK 33381 credit turnover',
      ruleCode: 'CUSTOMS_ENV_33381_MISMATCH',
      expected: vnaccsEnv,
      actual: tb33381Credit,
      titleVi: 'Chênh lệch thuế BVMT hàng nhập khẩu và TK 33381',
      titleEn: 'Import environmental tax mismatch against TK 33381 credit',
      descriptionVi: (d) => `Phát sinh Có TK 33381 (${canonical(tb33381Credit)} đ) khác thuế BVMT VNACCS (${canonical(vnaccsEnv)} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `TK 33381 credit (${canonical(tb33381Credit)} VND) differs from VNACCS env tax (${canonical(vnaccsEnv)} VND) by ${d} VND.`,
    });
  }

  // Soft warning if TK 33312 still has an unexpected closing balance
  if (hasTrialBalance && tb33312Closing.abs().greaterThan(tolerance)) {
    rows.push({
      key: 'customs_vat_tb_33312_closing',
      checkCode: 'customs_vat_tb_33312_closing',
      accountCode: '33312',
      labelVi: 'Số dư cuối kỳ TK 33312',
      labelEn: 'TK 33312 closing net balance',
      expectedAmount: '0',
      actualAmount: canonical(tb33312Closing),
      differenceAmount: canonical(tb33312Closing),
      status: 'warn',
    });
    findings.push({
      id: `customs-33312-closing-${input.period}`,
      pair: 'customs_vs_tb',
      checkCode: 'customs_vat_tb_33312_closing',
      ruleCode: 'CUSTOMS_VAT_TB_33312_CLOSING_BALANCE',
      severity: 'medium',
      status: 'flagged',
      accountCode: '33312',
      titleVi: 'TK 33312 còn số dư cuối kỳ chưa tất toán',
      titleEn: 'TK 33312 has an open closing balance',
      descriptionVi: `TK 33312 có số dư ròng cuối kỳ ${canonical(tb33312Closing)} đ; hãy kiểm tra chứng từ nộp thuế GNT 1702.`,
      descriptionEn: `TK 33312 closing net balance is ${canonical(tb33312Closing)} VND; review GNT 1702 tax payment vouchers.`,
      expectedAmount: '0',
      actualAmount: canonical(tb33312Closing),
      differenceAmount: canonical(tb33312Closing),
    });
  }

  let ct23aVariance: string | undefined;
  let ct24aVariance: string | undefined;
  if (hasDeclarations && input.htkkCt23a !== undefined) {
    const actual = new Decimal(input.htkkCt23a);
    const expected = new Decimal(ct23aComputed);
    ct23aVariance = canonical(actual.minus(expected));
    pushCheck({
      key: 'htkk_01gtgt_23a',
      pair: 'customs_vs_htkk',
      accountCode: '01/GTGT[23a]',
      labelVi: 'Chỉ tiêu [23a] 01/GTGT (Giá trị hàng hóa NK)',
      labelEn: '01/GTGT [23a] (Imported goods value)',
      ruleCode: 'HTKK_01GTGT_CT23A_MISMATCH',
      expected,
      actual,
      titleVi: 'Chỉ tiêu [23a] khác tổng giá trị nhập khẩu VNACCS',
      titleEn: '01/GTGT [23a] differs from VNACCS import total',
      descriptionVi: (d) => `Chỉ tiêu [23a] (${canonical(actual)} đ) khác tổng CIF + thuế vào giá vốn (${ct23aComputed} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `Indicator [23a] (${canonical(actual)} VND) differs from CIF + non-creditable import taxes (${ct23aComputed} VND) by ${d} VND.`,
    });
  }
  if (hasDeclarations && input.htkkCt24a !== undefined) {
    const actual = new Decimal(input.htkkCt24a);
    const expected = new Decimal(ct24aComputed);
    ct24aVariance = canonical(actual.minus(expected));
    pushCheck({
      key: 'htkk_01gtgt_24a',
      pair: 'customs_vs_htkk',
      accountCode: '01/GTGT[24a]',
      labelVi: 'Chỉ tiêu [24a] 01/GTGT (Thuế GTGT hàng NK)',
      labelEn: '01/GTGT [24a] (Import VAT)',
      ruleCode: 'HTKK_01GTGT_CT24A_MISMATCH',
      expected,
      actual,
      titleVi: 'Chỉ tiêu [24a] khác thuế GTGT nhập khẩu đối chiếu',
      titleEn: '01/GTGT [24a] differs from reconciled import VAT',
      descriptionVi: (d) => `Chỉ tiêu [24a] (${canonical(actual)} đ) khác số GTGT NK đối chiếu (${ct24aComputed} đ), chênh lệch ${d} đ.`,
      descriptionEn: (d) => `Indicator [24a] (${canonical(actual)} VND) differs from reconciled import VAT (${ct24aComputed} VND) by ${d} VND.`,
    });
  }

  let high = 0;
  let medium = 0;
  let low = 0;
  let missingSource = 0;
  for (const f of findings) {
    if (f.status === 'missing_source') missingSource += 1;
    if (f.severity === 'high') high += 1;
    else if (f.severity === 'medium') medium += 1;
    else low += 1;
  }

  const hasMissingSource = missingSource > 0;
  const passed = high === 0 && !hasMissingSource;
  const status: CustomsTieOutStatus = passed
    ? 'matched'
    : hasMissingSource && findings.every((f) => f.status === 'missing_source')
      ? 'incomplete'
      : 'mismatch';

  // Build preview drafts from remaining unposted shortfall so preview matches stage_proposal exactly.
  const remImportVat = Decimal.max(0, roundVnd(vnaccsVat).minus(tb33312Credit));
  const remImportDuty = Decimal.max(0, roundVnd(vnaccsDuty).minus(tb3333Credit));
  const remPaidVat = Decimal.max(0, roundVnd(gntVat).minus(tb33312Debit));
  const distinctPaymentDates = [...matchedVatByDate.keys()].sort(cmpCodeUnits);
  const paymentDrafts = allocateCustomsPaymentDrafts({
    matchedVatByDate,
    tb33312PeriodDebit: canonical(tb33312Debit),
    ...(input.ledger.tb33312DebitByDate ? { tb33312DebitByDate: input.ledger.tb33312DebitByDate } : {}),
    ...(input.ledger.tb33312TaggedDebitByDate ? { tb33312TaggedDebitByDate: input.ledger.tb33312TaggedDebitByDate } : {}),
    ...(input.ledger.tb33312UntaggedDebitByDate ? { tb33312UntaggedDebitByDate: input.ledger.tb33312UntaggedDebitByDate } : {}),
    ...(input.ledger.tb33312UntaggedDebit !== undefined ? { tb33312UntaggedDebit: input.ledger.tb33312UntaggedDebit } : {}),
  });
  const singlePaymentDate = distinctPaymentDates.length === 1 ? distinctPaymentDates[0] : undefined;
  const draftVouchers = buildCustomsDraftVouchers({
    period: input.period,
    entryDate: periodInfo.to,
    ...(singlePaymentDate ? { paymentEntryDate: singlePaymentDate } : {}),
    ...(distinctPaymentDates.length > 0 ? { paymentDrafts } : {}),
    regime: input.regime,
    vnaccsImportVatVnd: canonical(remImportVat),
    vnaccsImportDutyVnd: canonical(remImportDuty),
    gntImportVatPaidVnd: distinctPaymentDates.length > 0 ? '0' : canonical(remPaidVat),
  });

  return {
    period: input.period,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    hasData: true,
    status,
    passed,
    hasMissingSource,
    sourcesPresent: {
      declarations: hasDeclarations,
      gntReceipts: hasGntReceipts,
      trialBalance: hasTrialBalance,
      htkkReturn: hasHtkkReturn,
    },
    counts: { high, medium, low, missingSource, total: findings.length },
    rows,
    vat01GtgtSummary: {
      ct23aComputed,
      ct24aComputed,
      ct24aBasis,
      ...(input.htkkCt23a !== undefined ? { htkkCt23a: input.htkkCt23a } : {}),
      ...(input.htkkCt24a !== undefined ? { htkkCt24a: input.htkkCt24a } : {}),
      ...(ct23aVariance !== undefined ? { ct23aVariance } : {}),
      ...(ct24aVariance !== undefined ? { ct24aVariance } : {}),
    },
    totals: {
      importDeclarationCount: importDecls.length,
      excludedExportCount,
      excludedDomesticGntCount,
      vnaccsCifVnd: canonical(roundVnd(vnaccsCif)),
      vnaccsImportDutyVnd: canonical(roundVnd(vnaccsDuty)),
      vnaccsSctVnd: canonical(roundVnd(vnaccsSct)),
      vnaccsEnvTaxVnd: canonical(roundVnd(vnaccsEnv)),
      vnaccsImportVatVnd: canonical(roundVnd(vnaccsVat)),
      gntImportVatPaidVnd: canonical(roundVnd(gntVat)),
      gntImportDutyPaidVnd: canonical(roundVnd(gntDuty)),
      gntSctPaidVnd: canonical(roundVnd(gntSct)),
      gntEnvTaxPaidVnd: canonical(roundVnd(gntEnv)),
      tb33312PeriodCredit: canonical(tb33312Credit),
      tb33312PeriodDebit: canonical(tb33312Debit),
      tb33312ClosingNet: canonical(tb33312Closing),
      tb1331PeriodDebit: canonical(tb1331Debit),
      tb3333PeriodCredit: canonical(tb3333Credit),
      tb3332PeriodCredit: canonical(tb3332Credit),
      tb33381PeriodCredit: canonical(tb33381Credit),
    },
    findings,
    draftVouchers,
  };
}

export function selectCustomsDraftByKind(
  drafts: readonly CustomsDraftVoucherPreview[],
  kind: CustomsDraftKind,
): CustomsDraftVoucherPreview | undefined {
  return drafts.find((d) => d.kind === kind);
}
