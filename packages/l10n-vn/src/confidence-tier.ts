// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 3-tier confidence engine (#8837) for Approval Inbox proposals and bank statement matches.
// Uses decimal.js exclusively for score and threshold arithmetic (zero JS float math) and runs 100% with AI off.
// Invariant: 'high' tier NEVER auto-posts and NEVER bypasses R3 approval, MFA step-up, four-eyes, or signature confirmation.
import { Decimal } from './money.ts';

export const CONFIDENCE_TIERS = ['high', 'medium', 'low'] as const;
export type ConfidenceTier = (typeof CONFIDENCE_TIERS)[number];

export const CONFIDENCE_REASON_CODES = [
  'xml_signature_verified',
  'xml_signature_unverified',
  'ai_extracted_pdf',
  'ai_extracted_image',
  'non_invoice_proposal',
  'rule_vendor_exact',
  'rule_learned_keyword',
  'rule_vendor_default',
  'rule_builtin',
  'rule_user_chosen',
  'rule_unclassified',
  'rule_history_overridden',
  'high_value_amount',
  'failed_checks',
  'warn_checks',
  'anomaly_checks',
  'possible_duplicate',
  'bank_match_strong',
  'bank_match_learned',
  'bank_match_weak',
  'bank_match_ambiguous',
  'bank_match_none',
  'bank_account_learned',
  'bank_account_keyword',
  'bank_account_ai_suggested',
] as const;
export type ConfidenceReasonCode = (typeof CONFIDENCE_REASON_CODES)[number];

// Proposals at or above 20,000,000 VND (or the currency's SME threshold) are capped strictly below 'high' for mandatory careful review.
export const HIGH_VALUE_THRESHOLD_VND = '20000000';

// Default Global SME high-value threshold for ISO 4217 currencies not explicitly mapped below.
export const HIGH_VALUE_THRESHOLD_DEFAULT_GLOBAL = '1000';

// Deterministic currency-aware high-value thresholds covering every ISO 4217 code in CURRENCY_MINOR_UNITS.
export const HIGH_VALUE_THRESHOLDS_BY_CURRENCY: Readonly<Record<string, string>> = {
  VND: HIGH_VALUE_THRESHOLD_VND,
  USD: '1000',
  EUR: '1000',
  GBP: '1000',
  SGD: '1000',
  AUD: '1000',
  CAD: '1000',
  JPY: '150000',
  KRW: '1300000',
  CNY: '7000',
  THB: '35000',
  HKD: '8000',
  AED: '3500',
  NZD: '1500',
  INR: '80000',
  KWD: '300',
  BHD: '375',
  CLF: '25',
};

/** Returns the deterministic high-value confidence cap threshold as a canonical decimal string for bookCurrency (defaults to VND). */
export function highValueThresholdForCurrency(bookCurrency?: string | null): string {
  const code = (bookCurrency ?? 'VND').trim().toUpperCase();
  if (code === '' || code === 'VND') return HIGH_VALUE_THRESHOLD_VND;
  return Object.hasOwn(HIGH_VALUE_THRESHOLDS_BY_CURRENCY, code)
    ? HIGH_VALUE_THRESHOLDS_BY_CURRENCY[code]!
    : HIGH_VALUE_THRESHOLD_DEFAULT_GLOBAL;
}

const D0 = new Decimal('0.00');
const D_MAX = new Decimal('0.99');
const HIGH_THRESHOLD = new Decimal('0.85');
const MEDIUM_THRESHOLD = new Decimal('0.55');
const OVERRIDE_MEDIUM_CAP_RATIO = new Decimal('0.20');
const OVERRIDE_LOW_CAP_RATIO = new Decimal('0.50');
const OVERRIDE_PENALTY_WEIGHT = new Decimal('0.40');
const OVERRIDE_PENALTY_MAX = new Decimal('0.35');
const MEDIUM_CAP_SCORE = new Decimal('0.79');
const STRICT_MEDIUM_CAP_SCORE = new Decimal('0.74');
const IMAGE_CAP_SCORE = new Decimal('0.69');
const LOW_CAP_SCORE = new Decimal('0.49');
const SEVERE_LOW_CAP_SCORE = new Decimal('0.45');

const TIER_RANK: Readonly<Record<ConfidenceTier, number>> = {
  low: 0,
  medium: 1,
  high: 2,
};

export interface RuleOverrideStats {
  confirmed: number;
  overridden: number;
}

export interface ProposalLineRuleSource {
  source: 'learned' | 'vendor_default' | 'builtin' | 'user' | 'unclassified';
  ruleId?: string | null | undefined;
  scope?: 'vendor' | 'org' | null | undefined;
  matchKind?: 'description' | 'keyword' | null | undefined;
}

export interface ProposalConfidenceInput {
  kind: string;
  extractionMethod?: 'einvoice_xml' | 'pdf_text_ai' | 'image_ai' | string | null | undefined;
  signatureStatus?: string | null | undefined;
  total?: string | null | undefined;
  bookCurrency?: string | null | undefined;
  failedChecks?: number | undefined;
  warnChecks?: number | undefined;
  anomalyChecks?: number | undefined;
  unclassifiedLines?: number | undefined;
  duplicateOf?: string | null | undefined;
  ruleSources?: readonly ProposalLineRuleSource[] | undefined;
  learnedRuleIds?: readonly string[] | undefined;
  otherRuleLines?: number | undefined;
  ruleOverrideStats?: Readonly<Record<string, RuleOverrideStats>> | undefined;
  extracted?: boolean | undefined;
  requestedByAgent?: boolean | undefined;
  requestedByMcp?: boolean | undefined;
}

export type BankMatchReasonLike =
  | 'reminder'
  | 'tax_code'
  | 'invoice'
  | 'account'
  | 'learned'
  | 'name'
  | 'balance'
  | 'invoice_amount'
  | 'invoices_sum';

export interface BankMatchConfidenceInput {
  reason: BankMatchReasonLike | null;
  candidateCount: number;
  amount?: string | null | undefined;
  bookCurrency?: string | null | undefined;
  isAmbiguous?: boolean | undefined;
  ruleOverrideStats?: RuleOverrideStats | null | undefined;
}

export type BankAccountSuggestionSource = 'learned' | 'keyword' | 'ai';

export interface BankAccountSuggestionConfidenceInput {
  source: BankAccountSuggestionSource;
  amount?: string | null | undefined;
  bookCurrency?: string | null | undefined;
  isAmbiguous?: boolean | undefined;
  ruleOverrideStats?: RuleOverrideStats | null | undefined;
}

export interface ConfidenceEvaluation {
  tier: ConfidenceTier;
  score: string;
  reasons: ConfidenceReasonCode[];
}

function minTier(a: ConfidenceTier, b: ConfidenceTier): ConfidenceTier {
  return TIER_RANK[a] <= TIER_RANK[b] ? a : b;
}

function parseDecimalAmount(value: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  return new Decimal(cleaned);
}

function isHighValue(amount: string | null | undefined, bookCurrency?: string | null): boolean {
  const parsed = parseDecimalAmount(amount);
  if (parsed === null) return false;
  const threshold = new Decimal(highValueThresholdForCurrency(bookCurrency));
  return parsed.abs().greaterThanOrEqualTo(threshold);
}

function formatScore(value: InstanceType<typeof Decimal>): string {
  const clamped = Decimal.max(D0, Decimal.min(D_MAX, value));
  return clamped.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function addReason(reasons: ConfidenceReasonCode[], code: ConfidenceReasonCode): void {
  if (!reasons.includes(code)) reasons.push(code);
}

function applyOverridePenalty(
  stats: RuleOverrideStats,
  score: InstanceType<typeof Decimal>,
  maxTier: ConfidenceTier,
  scoreCap: InstanceType<typeof Decimal>,
  reasons: ConfidenceReasonCode[],
): { score: InstanceType<typeof Decimal>; maxTier: ConfidenceTier; scoreCap: InstanceType<typeof Decimal> } {
  const confirmed = Math.max(0, Math.trunc(stats.confirmed));
  const overridden = Math.max(0, Math.trunc(stats.overridden));
  const total = confirmed + overridden;
  if (overridden === 0 || total === 0) return { score, maxTier, scoreCap };

  const ratio = new Decimal(overridden).div(new Decimal(total));
  const penalty = Decimal.min(OVERRIDE_PENALTY_MAX, ratio.times(OVERRIDE_PENALTY_WEIGHT));
  let nextScore = score.minus(penalty);
  let nextMaxTier = maxTier;
  let nextCap = scoreCap;
  addReason(reasons, 'rule_history_overridden');

  if (ratio.greaterThanOrEqualTo(OVERRIDE_LOW_CAP_RATIO)) {
    nextMaxTier = minTier(nextMaxTier, 'low');
    nextCap = Decimal.min(nextCap, LOW_CAP_SCORE);
  } else if (ratio.greaterThanOrEqualTo(OVERRIDE_MEDIUM_CAP_RATIO)) {
    nextMaxTier = minTier(nextMaxTier, 'medium');
    nextCap = Decimal.min(nextCap, MEDIUM_CAP_SCORE);
  }
  if (nextScore.greaterThan(nextCap)) nextScore = nextCap;
  return { score: nextScore, maxTier: nextMaxTier, scoreCap: nextCap };
}

function finalizeEvaluation(
  rawScore: InstanceType<typeof Decimal>,
  maxTier: ConfidenceTier,
  scoreCap: InstanceType<typeof Decimal>,
  reasons: ConfidenceReasonCode[],
): ConfidenceEvaluation {
  let score = Decimal.min(rawScore, scoreCap);
  let tier: ConfidenceTier;
  if (maxTier === 'low' || score.lessThan(MEDIUM_THRESHOLD)) {
    tier = 'low';
    if (score.greaterThan(LOW_CAP_SCORE)) score = LOW_CAP_SCORE;
  } else if (maxTier === 'medium' || score.lessThan(HIGH_THRESHOLD)) {
    tier = 'medium';
    if (score.greaterThan(MEDIUM_CAP_SCORE)) score = MEDIUM_CAP_SCORE;
  } else {
    tier = 'high';
  }
  return {
    tier,
    score: formatScore(score),
    reasons,
  };
}

export function evaluateProposalConfidence(input: ProposalConfidenceInput): ConfidenceEvaluation {
  const reasons: ConfidenceReasonCode[] = [];
  const failedChecks = Math.max(0, Math.trunc(input.failedChecks ?? 0));
  const warnChecks = Math.max(0, Math.trunc(input.warnChecks ?? 0));
  const anomalyChecks = Math.max(0, Math.trunc(input.anomalyChecks ?? 0));
  const unclassifiedLines = Math.max(0, Math.trunc(input.unclassifiedLines ?? 0));
  const hasDuplicate = typeof input.duplicateOf === 'string' && input.duplicateOf.trim().length > 0;

  let score: InstanceType<typeof Decimal>;
  let maxTier: ConfidenceTier = 'high';
  let scoreCap: InstanceType<typeof Decimal> = D_MAX;

  if (input.kind !== 'finance.purchase') {
    score = new Decimal('0.65');
    maxTier = 'medium';
    scoreCap = MEDIUM_CAP_SCORE;
    addReason(reasons, 'non_invoice_proposal');
  } else {
    if (input.extractionMethod === 'einvoice_xml') {
      if (input.signatureStatus === 'verified') {
        score = new Decimal('0.95');
        addReason(reasons, 'xml_signature_verified');
      } else {
        score = new Decimal('0.65');
        maxTier = minTier(maxTier, 'medium');
        scoreCap = Decimal.min(scoreCap, STRICT_MEDIUM_CAP_SCORE);
        addReason(reasons, 'xml_signature_unverified');
      }
    } else if (input.extractionMethod === 'pdf_text_ai') {
      score = new Decimal('0.68');
      maxTier = minTier(maxTier, 'medium');
      scoreCap = Decimal.min(scoreCap, STRICT_MEDIUM_CAP_SCORE);
      addReason(reasons, 'ai_extracted_pdf');
    } else if (input.extractionMethod === 'image_ai') {
      score = new Decimal('0.58');
      maxTier = minTier(maxTier, 'medium');
      scoreCap = Decimal.min(scoreCap, IMAGE_CAP_SCORE);
      addReason(reasons, 'ai_extracted_image');
    } else {
      score = new Decimal('0.55');
      maxTier = minTier(maxTier, 'medium');
      scoreCap = Decimal.min(scoreCap, IMAGE_CAP_SCORE);
      if (input.signatureStatus === 'unverified' || input.signatureStatus === 'invalid' || input.signatureStatus === 'missing') {
        addReason(reasons, 'xml_signature_unverified');
      }
    }

    if ((input.requestedByAgent || input.requestedByMcp) && input.extracted === false) {
      maxTier = minTier(maxTier, 'medium');
      scoreCap = Decimal.min(scoreCap, STRICT_MEDIUM_CAP_SCORE);
    }

    // Rule provenance assessment across invoice lines.
    const sources = input.ruleSources ?? [];
    const hasUnclassifiedSource = unclassifiedLines > 0 || sources.some((s) => s.source === 'unclassified');
    if (hasUnclassifiedSource) {
      score = score.minus(new Decimal('0.35'));
      maxTier = minTier(maxTier, 'low');
      scoreCap = Decimal.min(scoreCap, LOW_CAP_SCORE);
      addReason(reasons, 'rule_unclassified');
    } else if (sources.length > 0) {
      let hasBuiltin = false;
      let hasVendorDefault = false;
      let hasLearnedOther = false;
      let hasVendorExact = false;
      let hasUser = false;
      for (const s of sources) {
        if (s.source === 'builtin') hasBuiltin = true;
        else if (s.source === 'vendor_default') hasVendorDefault = true;
        else if (s.source === 'user') hasUser = true;
        else if (s.source === 'learned') {
          if (s.scope === 'vendor' && s.matchKind === 'description') hasVendorExact = true;
          else hasLearnedOther = true;
        }
      }
      if (hasBuiltin) {
        score = score.minus(new Decimal('0.16'));
        maxTier = minTier(maxTier, 'medium');
        scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
        addReason(reasons, 'rule_builtin');
      } else if (hasVendorDefault) {
        score = score.minus(new Decimal('0.06'));
        addReason(reasons, 'rule_vendor_default');
      } else if (hasLearnedOther) {
        score = score.minus(new Decimal('0.04'));
        addReason(reasons, 'rule_learned_keyword');
      } else if (hasVendorExact) {
        score = score.plus(new Decimal('0.03'));
        addReason(reasons, 'rule_vendor_exact');
      } else if (hasUser) {
        addReason(reasons, 'rule_user_chosen');
      }
    } else {
      const learnedCount = input.learnedRuleIds?.length ?? 0;
      const otherLines = Math.max(0, Math.trunc(input.otherRuleLines ?? 0));
      if (learnedCount > 0 && otherLines === 0) {
        score = score.minus(new Decimal('0.04'));
        addReason(reasons, 'rule_learned_keyword');
      } else if (otherLines > 0) {
        score = score.minus(new Decimal('0.16'));
        maxTier = minTier(maxTier, 'medium');
        scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
        addReason(reasons, 'rule_builtin');
      }
    }

    // Historical learned-rule override ratio penalty.
    if (input.ruleOverrideStats) {
      const ids = new Set<string>();
      for (const id of input.learnedRuleIds ?? []) {
        if (id) ids.add(id.toLowerCase());
      }
      for (const s of sources) {
        if (s.source === 'learned' && s.ruleId) ids.add(s.ruleId.toLowerCase());
      }
      let confirmed = 0;
      let overridden = 0;
      for (const id of ids) {
        const entry = input.ruleOverrideStats[id];
        if (entry) {
          confirmed += Math.max(0, Math.trunc(entry.confirmed));
          overridden += Math.max(0, Math.trunc(entry.overridden));
        }
      }
      if (overridden > 0) {
        const applied = applyOverridePenalty({ confirmed, overridden }, score, maxTier, scoreCap, reasons);
        score = applied.score;
        maxTier = applied.maxTier;
        scoreCap = applied.scoreCap;
      }
    }
  }

  // Hard risk caps (STRICT INVARIANT: none of these can ever remain in 'high').
  if (isHighValue(input.total, input.bookCurrency)) {
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'high_value_amount');
  }
  if (warnChecks > 0) {
    score = score.minus(new Decimal('0.15'));
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, STRICT_MEDIUM_CAP_SCORE);
    addReason(reasons, 'warn_checks');
  }
  if (anomalyChecks > 0) {
    score = score.minus(new Decimal('0.30'));
    maxTier = minTier(maxTier, 'low');
    scoreCap = Decimal.min(scoreCap, LOW_CAP_SCORE);
    addReason(reasons, 'anomaly_checks');
  }
  if (hasDuplicate) {
    score = score.minus(new Decimal('0.40'));
    maxTier = minTier(maxTier, 'low');
    scoreCap = Decimal.min(scoreCap, SEVERE_LOW_CAP_SCORE);
    addReason(reasons, 'possible_duplicate');
  }
  if (failedChecks > 0) {
    score = score.minus(new Decimal('0.45'));
    maxTier = minTier(maxTier, 'low');
    scoreCap = Decimal.min(scoreCap, SEVERE_LOW_CAP_SCORE);
    addReason(reasons, 'failed_checks');
  }

  return finalizeEvaluation(score, maxTier, scoreCap, reasons);
}

export function evaluateBankMatchConfidence(input: BankMatchConfidenceInput): ConfidenceEvaluation {
  const reasons: ConfidenceReasonCode[] = [];
  const candidateCount = Math.max(0, Math.trunc(input.candidateCount));
  if (input.reason === null || candidateCount === 0) {
    return { tier: 'low', score: '0.00', reasons: ['bank_match_none'] };
  }

  let score: InstanceType<typeof Decimal>;
  let maxTier: ConfidenceTier = 'high';
  let scoreCap: InstanceType<typeof Decimal> = D_MAX;

  if (input.reason === 'reminder' || input.reason === 'tax_code' || input.reason === 'invoice') {
    score = new Decimal('0.94');
    if (!input.isAmbiguous) addReason(reasons, 'bank_match_strong');
  } else if (input.reason === 'account') {
    score = new Decimal('0.79');
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'bank_match_learned');
  } else if (input.reason === 'learned') {
    score = new Decimal('0.78');
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'bank_match_learned');
  } else if (input.reason === 'name') {
    score = new Decimal('0.76');
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'bank_match_learned');
  } else if (input.reason === 'invoices_sum') {
    score = new Decimal('0.45');
    maxTier = minTier(maxTier, 'low');
    scoreCap = Decimal.min(scoreCap, LOW_CAP_SCORE);
    addReason(reasons, 'bank_match_weak');
  } else {
    score = new Decimal('0.58');
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, IMAGE_CAP_SCORE);
    addReason(reasons, 'bank_match_weak');
  }

  if (input.isAmbiguous || candidateCount > 1) {
    score = score.minus(new Decimal('0.25'));
    maxTier = minTier(maxTier, input.isAmbiguous ? 'low' : 'medium');
    scoreCap = Decimal.min(scoreCap, input.isAmbiguous ? LOW_CAP_SCORE : new Decimal('0.65'));
    addReason(reasons, 'bank_match_ambiguous');
  }

  if (isHighValue(input.amount, input.bookCurrency)) {
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'high_value_amount');
  }

  if (input.ruleOverrideStats) {
    const applied = applyOverridePenalty(input.ruleOverrideStats, score, maxTier, scoreCap, reasons);
    score = applied.score;
    maxTier = applied.maxTier;
    scoreCap = applied.scoreCap;
  }

  return finalizeEvaluation(score, maxTier, scoreCap, reasons);
}

// Deterministic confidence tiering for bank statement account suggestions (#8838).
// Invariant: LLM picks ('ai') and no-party account heuristics are strictly capped below 'high' (never auto-posted).
export function evaluateBankAccountSuggestionConfidence(input: BankAccountSuggestionConfidenceInput): ConfidenceEvaluation {
  const reasons: ConfidenceReasonCode[] = [];
  let score: InstanceType<typeof Decimal>;
  let maxTier: ConfidenceTier = 'medium';
  let scoreCap: InstanceType<typeof Decimal> = MEDIUM_CAP_SCORE;

  if (input.source === 'learned') {
    score = new Decimal('0.78');
    addReason(reasons, 'bank_account_learned');
  } else if (input.source === 'keyword') {
    score = new Decimal('0.68');
    scoreCap = Decimal.min(scoreCap, STRICT_MEDIUM_CAP_SCORE);
    addReason(reasons, 'bank_account_keyword');
  } else {
    score = new Decimal('0.58');
    scoreCap = Decimal.min(scoreCap, IMAGE_CAP_SCORE);
    addReason(reasons, 'bank_account_ai_suggested');
  }

  if (input.isAmbiguous) {
    score = score.minus(new Decimal('0.25'));
    maxTier = minTier(maxTier, 'low');
    scoreCap = Decimal.min(scoreCap, LOW_CAP_SCORE);
    addReason(reasons, 'bank_match_ambiguous');
  }

  if (isHighValue(input.amount, input.bookCurrency)) {
    maxTier = minTier(maxTier, 'medium');
    scoreCap = Decimal.min(scoreCap, MEDIUM_CAP_SCORE);
    addReason(reasons, 'high_value_amount');
  }

  if (input.ruleOverrideStats) {
    const applied = applyOverridePenalty(input.ruleOverrideStats, score, maxTier, scoreCap, reasons);
    score = applied.score;
    maxTier = applied.maxTier;
    scoreCap = applied.scoreCap;
  }

  return finalizeEvaluation(score, maxTier, scoreCap, reasons);
}
