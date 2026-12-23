// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for 1-Page Owner Tax Confirmation Brief (#8732, BRIEF-1; Refs #8572):
// - Deterministic decimal.js payable aggregation for VAT, CIT, PIT, and FCT (never JS floats).
// - Deterministic SHA-256 ledger fingerprint and brief snapshot hash for read-time auto-invalidation
//   whenever new journal entries or tax filing receipts are recorded after confirmation.
// - R2 vs R3 escalation rule: R2 when hardBlockers === 0, R3 (fresh MFA) when hardBlockers > 0.
import { createHash } from 'node:crypto';
import { money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import type { TaxRiskBand } from './tax-risk-audit.ts';
import type { StatementsRegime } from './tt99-reports.ts';
import type { VatRate } from './vat-return.ts';

export const OWNER_TAX_BRIEF_CONFIRMATION_STATUSES = ['unconfirmed', 'confirmed', 'invalidated'] as const;
export type OwnerTaxBriefConfirmationStatus = (typeof OWNER_TAX_BRIEF_CONFIRMATION_STATUSES)[number];

export const OWNER_TAX_BRIEF_INVALIDATED_REASONS = [
  'new_entries_posted',
  'filing_receipts_changed',
  'brief_changed',
] as const;
export type OwnerTaxBriefInvalidatedReason = (typeof OWNER_TAX_BRIEF_INVALIDATED_REASONS)[number];

export const OWNER_TAX_BRIEF_RISK_LEVELS = ['R2', 'R3'] as const;
export type OwnerTaxBriefRiskLevel = (typeof OWNER_TAX_BRIEF_RISK_LEVELS)[number];

export interface OwnerTaxBriefVatSummary {
  taxableBase: Money | null;
  outputVat: Money;
  inputVat: Money;
  carriedIn: Money;
  deductible: Money;
  ledger3331Balance: Money;
  ledger133Balance: Money;
  payable: Money;
}

export interface OwnerTaxBriefCitSummary {
  householdExempt: boolean;
  tt58PercentageMethod?: true;
  quarter: string | null;
  ratePercent: string | null;
  taxableBase: Money | null;
  estimatedQuarter: Money;
  ledger3334Balance: Money;
  payable: Money;
}

export interface OwnerTaxBriefPitSummary {
  ledger3335Balance: Money;
  payable: Money;
}

export interface OwnerTaxBriefFctSummary {
  ledger33382Balance: Money;
  payable: Money;
}

export interface OwnerTaxBriefRiskSummary {
  score: number;
  riskBand: TaxRiskBand;
  hardBlockers: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  requiredRiskLevel: OwnerTaxBriefRiskLevel;
}

export interface OwnerTaxBriefSnapshot {
  period: string;
  legalEntityId: string;
  entityKind: 'company' | 'household';
  regime: StatementsRegime;
  vat: OwnerTaxBriefVatSummary;
  cit: OwnerTaxBriefCitSummary;
  pit: OwnerTaxBriefPitSummary;
  fct: OwnerTaxBriefFctSummary;
  totalTaxPayable: Money;
  risk: OwnerTaxBriefRiskSummary;
  ledgerFingerprint: string;
  ledgerEntriesFingerprint?: string;
}

export interface OwnerTaxBriefLedgerEntriesFingerprintInput {
  period: string;
  legalEntityId: string;
  entryCount: string;
  maxEntryId: string | null;
  maxEntryCreatedAt: string | null;
  lineCount: string;
  sumDebit: string;
  sumCredit: string;
}

export interface OwnerTaxBriefLedgerFingerprintInput extends OwnerTaxBriefLedgerEntriesFingerprintInput {
  receiptCount: string;
  latestReceiptId: string | null;
  latestReceiptCreatedAt: string | null;
}

export function positivePayable(amount: string): Money {
  const value = money(amount);
  return value.greaterThan(0) ? canonical(value) : '0';
}

export function quarterOfMonth(month: string): string {
  const year = month.slice(0, 4);
  const m = Number(month.slice(5, 7));
  const q = Math.floor((m - 1) / 3) + 1;
  return `${year}-Q${q}`;
}

export function relevantReceiptPeriodsForMonth(month: string): readonly [string, string, string] {
  return [month, quarterOfMonth(month), month.slice(0, 4)] as const;
}

export function requiredConfirmationRiskLevel(hardBlockers: number): OwnerTaxBriefRiskLevel {
  return hardBlockers > 0 ? 'R3' : 'R2';
}

// Matches Form 01/GTGT indicator [27] ([29] 0% + [30] 5% + [32] 8%/10% + [32a] KKKNT),
// excluding KCT ([26] non-taxable sales) and unclassified 'other' rates.
const VAT_TAXABLE_RATES: ReadonlySet<VatRate> = new Set(['0', '5', '8', '10', 'KKKNT']);

export function computeVatTaxableBase(
  byRate: ReadonlyArray<{ rate: VatRate; taxable: Money }>,
  available = true,
): Money | null {
  if (!available) return null;
  const total = byRate.reduce<DecimalValue>(
    (acc, row) => (VAT_TAXABLE_RATES.has(row.rate) ? acc.plus(money(row.taxable)) : acc),
    money('0'),
  );
  return canonical(total);
}

// Aligns with citFigures() in domain/cit-estimate.ts (CIT(YTD) - CIT(before)),
// offsetting prior-quarter losses within the same fiscal year against current-quarter profit.
export function computeCitTaxableBase(profitYtd: string, profitQuarter: string): Money {
  const ytd = money(profitYtd);
  const before = ytd.minus(money(profitQuarter));
  const positiveYtd = ytd.greaterThan(0) ? ytd : money('0');
  const positiveBefore = before.greaterThan(0) ? before : money('0');
  return positivePayable(positiveYtd.minus(positiveBefore).toFixed());
}

export function computeVatPayable(input: {
  outputVat: string;
  inputVat: string;
  carriedIn: string;
  deductible: string;
  ledger3331Balance: string;
  ledger133Balance: string;
  hasReturnActivity: boolean;
}): Money {
  if (input.hasReturnActivity) {
    const netReturn = money(input.outputVat).minus(money(input.deductible)).minus(money(input.carriedIn));
    return netReturn.greaterThan(0) ? canonical(netReturn) : '0';
  }
  const netLedger = money(input.ledger3331Balance).minus(money(input.ledger133Balance));
  return netLedger.greaterThan(0) ? canonical(netLedger) : '0';
}

export function computeTotalTaxPayable(parts: {
  vatPayable: string;
  citPayable: string;
  pitPayable: string;
  fctPayable: string;
}): Money {
  const total = money(positivePayable(parts.vatPayable))
    .plus(money(positivePayable(parts.citPayable)))
    .plus(money(positivePayable(parts.pitPayable)))
    .plus(money(positivePayable(parts.fctPayable)));
  return canonical(total);
}

export function computeLedgerEntriesFingerprint(input: OwnerTaxBriefLedgerEntriesFingerprintInput): string {
  const payload = JSON.stringify({
    v: 1,
    period: input.period,
    legalEntityId: input.legalEntityId.toLowerCase(),
    entryCount: input.entryCount,
    maxEntryId: input.maxEntryId ? input.maxEntryId.toLowerCase() : null,
    maxEntryCreatedAt: input.maxEntryCreatedAt,
    lineCount: input.lineCount,
    sumDebit: canonical(money(input.sumDebit)),
    sumCredit: canonical(money(input.sumCredit)),
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function computeLedgerFingerprint(input: OwnerTaxBriefLedgerFingerprintInput): string {
  const payload = JSON.stringify({
    v: 1,
    period: input.period,
    legalEntityId: input.legalEntityId.toLowerCase(),
    entryCount: input.entryCount,
    maxEntryId: input.maxEntryId ? input.maxEntryId.toLowerCase() : null,
    maxEntryCreatedAt: input.maxEntryCreatedAt,
    lineCount: input.lineCount,
    sumDebit: canonical(money(input.sumDebit)),
    sumCredit: canonical(money(input.sumCredit)),
    receiptCount: input.receiptCount,
    latestReceiptId: input.latestReceiptId ? input.latestReceiptId.toLowerCase() : null,
    latestReceiptCreatedAt: input.latestReceiptCreatedAt,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function computeBriefSha256(snapshot: OwnerTaxBriefSnapshot): string {
  const { ledgerEntriesFingerprint: _ignored, ...canonicalSnapshot } = snapshot;
  return createHash('sha256').update(JSON.stringify(canonicalSnapshot)).digest('hex');
}

// Backward-compatible hash for pre-deploy confirmations stored before vat.taxableBase / cit.taxableBase existed.
// Preserves the exact key order of OwnerTaxBriefSnapshot so JSON.stringify matches legacy brief_sha256 byte-for-byte.
export function computeLegacyBriefSha256(snapshot: OwnerTaxBriefSnapshot): string {
  const { taxableBase: _vatBase, ...legacyVat } = snapshot.vat;
  const { taxableBase: _citBase, ...legacyCit } = snapshot.cit;
  const legacySnapshot = {
    period: snapshot.period,
    legalEntityId: snapshot.legalEntityId,
    entityKind: snapshot.entityKind,
    regime: snapshot.regime,
    vat: legacyVat,
    cit: legacyCit,
    pit: snapshot.pit,
    fct: snapshot.fct,
    totalTaxPayable: snapshot.totalTaxPayable,
    risk: snapshot.risk,
    ledgerFingerprint: snapshot.ledgerFingerprint,
  };
  return createHash('sha256').update(JSON.stringify(legacySnapshot)).digest('hex');
}

export interface ConfirmationStatusSubject {
  ledgerFingerprint: string;
  briefSha256: string;
  ledgerEntriesFingerprint?: string | null;
}

export function resolveConfirmationStatus(
  live: ConfirmationStatusSubject,
  latest: ConfirmationStatusSubject | null,
): {
  confirmationStatus: OwnerTaxBriefConfirmationStatus;
  invalidatedReason: OwnerTaxBriefInvalidatedReason | null;
} {
  if (latest === null) {
    return { confirmationStatus: 'unconfirmed', invalidatedReason: null };
  }
  if (latest.ledgerFingerprint === live.ledgerFingerprint && latest.briefSha256 === live.briefSha256) {
    return { confirmationStatus: 'confirmed', invalidatedReason: null };
  }
  if (latest.ledgerFingerprint !== live.ledgerFingerprint) {
    if (
      live.ledgerEntriesFingerprint &&
      latest.ledgerEntriesFingerprint &&
      live.ledgerEntriesFingerprint === latest.ledgerEntriesFingerprint
    ) {
      return { confirmationStatus: 'invalidated', invalidatedReason: 'filing_receipts_changed' };
    }
    return { confirmationStatus: 'invalidated', invalidatedReason: 'new_entries_posted' };
  }
  return { confirmationStatus: 'invalidated', invalidatedReason: 'brief_changed' };
}
