// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain engine for Ly self-learning expense categorization & costObject rules (Wave 31-2, Refs #13375).
// - Detects repeated human categorization corrections -> pending_approval candidates (never auto-activates).
// - Rejects conflicting overrides cleanly (no silent rule flip on mixed human decisions).
// - Matches ONLY active approved rules of the entity's active regime in strict specificity order:
//   vendor + keyword > vendor only > keyword only, then lowest priority, highest evidenceCount, oldest approvedAt, id.
// - Pre-fills unposted draft proposals only; never auto-posts anything.
import type {
  AccountingRegime,
  CostObjectTag,
  ExpenseCatAppliedLineOut,
  ExpenseCatCorrectionSampleIn,
  ExpenseCatDraftLineIn,
  ExpenseCatMatchSpecificity,
  ExpenseCatRuleOut,
  ExpenseCatVatRate,
} from '@ludy/kernel-contract';
import { foldVietnamese } from './portal-status.ts';

export const EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT = 2;
export const EXPENSE_CAT_RULES_LIST_LIMIT = 500;
export const EXPENSE_CAT_RULES_MATCH_LIMIT = 500;
export const EXPENSE_CAT_KEYWORD_MAX_CHARS = 200;
export const EXPENSE_CAT_PAYEE_MAX_CHARS = 200;
export const EXPENSE_CAT_SOURCE_REFS_MAX = 20;

const EXPENSE_NOISE_WORDS = new Set([
  'ck', 'tt', 'nd', 'ibft', 'napas', 'ft', 'trace', 'ref', 'ib', 'qr', 'vietqr',
  'hd', 'mst', 'so', 'ngay', 'thang', 'nam', 'hoa', 'don', 'hop', 'dong',
  'thanh', 'toan', 'chuyen', 'khoan', 'tien', 'cho', 'cua', 'va', 'tu', 'den',
  'qua', 'the', 'ma', 'giao', 'dich', 'noi', 'dung', 'vnd', 'usd', 'inv', 'invoice',
  'payment', 'paid', 'receipt', 'bill', 'po', 'no', 'ltd', 'co', 'inc', 'llc', 'jsc',
  'tnhh', 'cp', 'cty', 'cong', 'ty', 'mtv',
]);

const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+/gu;
const URL_RE = /\bhttps?:\S*|\bwww\.\S+|\b[\w-]+(?:\.[\w-]+)+\/\S*/giu;
const HTML_TAG_RE = /<[^>]*>/g;
const HANDLE_RE = /@[\p{L}\p{N}_]+/gu;
const DIGIT_RUN_RE = /\p{Nd}+/gu;

/** Normalizes a payee name for deterministic matching (folded, lowercase, collapsed spaces). */
export function normalizePayeeName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = foldVietnamese(raw)
    .replace(EMAIL_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, EXPENSE_CAT_PAYEE_MAX_CHARS)
    .trim();
  return cleaned.length >= 2 ? cleaned : null;
}

/** Deterministic PII-safe keyword extraction from a description or user-supplied keyword. */
export function normalizeExpenseKeyword(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const stripped = raw
    .normalize('NFKC')
    .replace(HTML_TAG_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(HANDLE_RE, ' ')
    .replace(DIGIT_RUN_RE, ' ');
  const tokens = foldVietnamese(stripped)
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 2 && !EXPENSE_NOISE_WORDS.has(t));
  if (tokens.length === 0) return null;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    unique.push(tok);
    if (unique.length >= 5) break;
  }
  const keyword = unique.join(' ').slice(0, EXPENSE_CAT_KEYWORD_MAX_CHARS).trim();
  return keyword.length >= 2 ? keyword : null;
}

export function normalizeCostObjectTag(tag: CostObjectTag | null | undefined): CostObjectTag | null {
  if (!tag) return null;
  const code = tag.code.trim().toUpperCase();
  if (!code) return null;
  return {
    kind: tag.kind,
    code,
    ...(tag.id ? { id: tag.id.trim().toLowerCase() } : {}),
  };
}

export function costObjectKey(tag: CostObjectTag | null | undefined): string {
  const norm = normalizeCostObjectTag(tag);
  if (!norm) return '';
  return `${norm.kind}:${norm.code}:${norm.id ?? ''}`;
}

export function targetFingerprint(target: {
  expenseAccountCode: string;
  vatRateCode: ExpenseCatVatRate | null;
  costObject: CostObjectTag | null;
}): string {
  return `${target.expenseAccountCode.trim()}|${target.vatRateCode ?? ''}|${costObjectKey(target.costObject)}`;
}

export interface ExpenseRuleMatcher {
  vendorPartyId: string | null;
  normalizedPayee: string | null;
  keyword: string | null;
}

export function matcherKey(m: ExpenseRuleMatcher): string {
  return `${m.vendorPartyId ? m.vendorPartyId.trim().toLowerCase() : ''}|${m.normalizedPayee ?? ''}|${m.keyword ?? ''}`;
}

export interface DetectedCandidateRule {
  vendorPartyId: string | null;
  normalizedPayee: string | null;
  keyword: string | null;
  matchLabel: string;
  expenseAccountCode: string;
  vatRateCode: ExpenseCatVatRate | null;
  costObject: CostObjectTag | null;
  evidenceCount: number;
  sourceRefs: string[];
}

export interface SkippedCandidateGroup {
  vendorPartyId: string | null;
  normalizedPayee: string | null;
  keyword: string | null;
  count: number;
  reason: 'missing_matcher' | 'below_threshold' | 'conflicting_override';
}

export interface DetectCandidatesResult {
  candidates: DetectedCandidateRule[];
  skipped: SkippedCandidateGroup[];
}

export function countSkippedConflicts(skipped: readonly SkippedCandidateGroup[]): number {
  let count = 0;
  for (const item of skipped) {
    if (item.reason === 'conflicting_override') count += 1;
  }
  return count;
}

/**
 * Reconciles evidence_count and source_refs when new agreeing corrections match an existing pending rule.
 * Incremental cross-run deduplication is bounded by the EXPENSE_CAT_SOURCE_REFS_MAX (20) retained ref window
 * (matching the DB CHECK without adding an overflow table/column):
 * - Never inflates evidence_count from mergedRefs.length alone.
 * - Clamps added refs by candidate.evidenceCount so malformed/extra refs cannot overcount.
 * - Stops incrementing on unretained refs once 20 refs are stored so retries cannot inflate tie-breaking scores.
 * - Still preserves a single run's full candidate.evidenceCount when it exceeds 20.
 */
export function reconcileExpenseRuleEvidence(
  existing: { evidenceCount: number; sourceRefs: readonly string[] },
  candidate: { evidenceCount: number; sourceRefs: readonly string[] },
): { evidenceCount: number; sourceRefs: string[] } {
  const existingRefs: string[] = [];
  const seen = new Set<string>();
  for (const ref of existing.sourceRefs) {
    if (typeof ref !== 'string') continue;
    const trimmed = ref.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    existingRefs.push(trimmed);
    if (existingRefs.length >= EXPENSE_CAT_SOURCE_REFS_MAX) break;
  }

  const mergedRefs = [...existingRefs];
  for (const ref of candidate.sourceRefs) {
    if (mergedRefs.length >= EXPENSE_CAT_SOURCE_REFS_MAX) break;
    if (typeof ref !== 'string') continue;
    const trimmed = ref.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    mergedRefs.push(trimmed);
  }

  const existingCount = Math.max(0, existing.evidenceCount);
  const candidateCount = Math.max(0, candidate.evidenceCount);
  const addedTrackedRefs = Math.min(Math.max(0, mergedRefs.length - existingRefs.length), candidateCount);
  const evidenceCount = Math.max(existingCount + addedTrackedRefs, candidateCount);
  return { evidenceCount, sourceRefs: mergedRefs };
}

/**
 * Inspects human categorization corrections and yields pending_approval candidate rules
 * strictly when repeated corrections >= minOccurrences agree with zero conflicting overrides.
 */
export function detectCandidateExpenseRules(
  samples: readonly ExpenseCatCorrectionSampleIn[],
  opts: { minOccurrences?: number } = {},
): DetectCandidatesResult {
  const minOccurrences = Math.max(2, opts.minOccurrences ?? EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT);
  interface Group {
    vendorPartyId: string | null;
    normalizedPayee: string | null;
    keyword: string | null;
    matchLabel: string;
    items: Array<{
      fp: string;
      expenseAccountCode: string;
      vatRateCode: ExpenseCatVatRate | null;
      costObject: CostObjectTag | null;
      sourceRef: string | null;
      correctedAt: string;
    }>;
  }
  const groups = new Map<string, Group>();
  const skipped: SkippedCandidateGroup[] = [];

  for (const sample of samples) {
    const vendorPartyId = sample.vendorPartyId ? sample.vendorPartyId.trim().toLowerCase() : null;
    const normalizedPayee = normalizePayeeName(sample.payee);
    const keyword = normalizeExpenseKeyword(sample.description);
    if (!vendorPartyId && !normalizedPayee && !keyword) {
      skipped.push({ vendorPartyId: null, normalizedPayee: null, keyword: null, count: 1, reason: 'missing_matcher' });
      continue;
    }
    const matcher: ExpenseRuleMatcher = { vendorPartyId, normalizedPayee, keyword };
    const key = matcherKey(matcher);
    let group = groups.get(key);
    if (!group) {
      const labelParts: string[] = [];
      if (sample.payee?.trim()) labelParts.push(sample.payee.trim());
      if (keyword) labelParts.push(keyword);
      group = {
        ...matcher,
        matchLabel: (labelParts.join(' | ') || keyword || normalizedPayee || vendorPartyId || '').slice(0, 500),
        items: [],
      };
      groups.set(key, group);
    }
    const costObject = normalizeCostObjectTag(sample.costObject);
    const vatRateCode = sample.vatRateCode ?? null;
    const expenseAccountCode = sample.expenseAccountCode.trim();
    group.items.push({
      fp: targetFingerprint({ expenseAccountCode, vatRateCode, costObject }),
      expenseAccountCode,
      vatRateCode,
      costObject,
      sourceRef: sample.sourceRef?.trim() || null,
      correctedAt: sample.correctedAt ?? '',
    });
  }

  const candidates: DetectedCandidateRule[] = [];
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key) as Group;
    const seenBySource = new Map<string, Group['items'][number]>();
    const deduped: Group['items'] = [];
    for (const it of group.items) {
      if (it.sourceRef) {
        const prev = seenBySource.get(it.sourceRef);
        if (prev && prev.fp === it.fp) continue;
        seenBySource.set(it.sourceRef, it);
      }
      deduped.push(it);
    }
    if (deduped.length < minOccurrences) {
      skipped.push({
        vendorPartyId: group.vendorPartyId,
        normalizedPayee: group.normalizedPayee,
        keyword: group.keyword,
        count: deduped.length,
        reason: 'below_threshold',
      });
      continue;
    }
    const distinctTargets = new Set(deduped.map((it) => it.fp));
    if (distinctTargets.size > 1) {
      skipped.push({
        vendorPartyId: group.vendorPartyId,
        normalizedPayee: group.normalizedPayee,
        keyword: group.keyword,
        count: deduped.length,
        reason: 'conflicting_override',
      });
      continue;
    }
    const first = deduped[0] as Group['items'][number];
    const refs: string[] = [];
    const seenRefs = new Set<string>();
    for (const it of deduped) {
      if (it.sourceRef && !seenRefs.has(it.sourceRef)) {
        seenRefs.add(it.sourceRef);
        refs.push(it.sourceRef.slice(0, 120));
        if (refs.length >= EXPENSE_CAT_SOURCE_REFS_MAX) break;
      }
    }
    candidates.push({
      vendorPartyId: group.vendorPartyId,
      normalizedPayee: group.normalizedPayee,
      keyword: group.keyword,
      matchLabel: group.matchLabel,
      expenseAccountCode: first.expenseAccountCode,
      vatRateCode: first.vatRateCode,
      costObject: first.costObject,
      evidenceCount: deduped.length,
      sourceRefs: refs,
    });
  }

  return { candidates, skipped };
}

export type MatchableExpenseRule = Pick<
  ExpenseCatRuleOut,
  | 'id'
  | 'vendorPartyId'
  | 'normalizedPayee'
  | 'keyword'
  | 'regime'
  | 'expenseAccountCode'
  | 'vatRateCode'
  | 'costObject'
  | 'status'
  | 'priority'
  | 'evidenceCount'
  | 'approvedAt'
>;

export interface ExpenseRuleMatch {
  rule: MatchableExpenseRule;
  specificity: ExpenseCatMatchSpecificity;
  tierScore: number;
}

function descriptionContainsKeyword(foldedDescription: string, keyword: string): boolean {
  const haystack = ` ${foldedDescription} `;
  const needle = ` ${keyword} `;
  return haystack.includes(needle);
}

function ruleSpecificity(rule: Pick<MatchableExpenseRule, 'vendorPartyId' | 'normalizedPayee' | 'keyword'>): {
  specificity: ExpenseCatMatchSpecificity;
  tierScore: number;
} {
  const hasVendorId = rule.vendorPartyId !== null;
  const hasPayee = rule.normalizedPayee !== null;
  const hasVendor = hasVendorId || hasPayee;
  const hasKeyword = rule.keyword !== null;
  if (hasVendor && hasKeyword) {
    return { specificity: 'vendor_and_keyword', tierScore: hasVendorId ? 40 : 35 };
  }
  if (hasVendor) {
    return { specificity: 'vendor_only', tierScore: hasVendorId ? 30 : 25 };
  }
  return { specificity: 'keyword_only', tierScore: 10 };
}

/**
 * Deterministically picks the single best active rule for a draft line in the entity's active regime.
 * Pending, disabled, rejected, and cross-regime rules are never matched.
 */
export function matchExpenseCategorizationRule(
  rules: readonly MatchableExpenseRule[],
  regime: AccountingRegime,
  line: Pick<ExpenseCatDraftLineIn, 'vendorPartyId' | 'payee' | 'description'>,
): ExpenseRuleMatch | null {
  const lineVendorId = line.vendorPartyId ? line.vendorPartyId.trim().toLowerCase() : null;
  const linePayee = normalizePayeeName(line.payee);
  const foldedDesc = foldVietnamese(line.description).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  const normalizedDescKeywords = normalizeExpenseKeyword(line.description) ?? '';

  const hits: ExpenseRuleMatch[] = [];
  for (const rule of rules) {
    if (rule.status !== 'active') continue;
    if (rule.regime !== regime) continue;

    if (rule.vendorPartyId !== null) {
      if (!lineVendorId || rule.vendorPartyId.trim().toLowerCase() !== lineVendorId) continue;
    }
    if (rule.normalizedPayee !== null) {
      if (!linePayee || rule.normalizedPayee !== linePayee) continue;
    }
    if (rule.keyword !== null) {
      const ruleKw = foldVietnamese(rule.keyword).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!ruleKw) continue;
      const inRaw = descriptionContainsKeyword(foldedDesc, ruleKw);
      const inNorm = normalizedDescKeywords.length > 0 && descriptionContainsKeyword(normalizedDescKeywords, ruleKw);
      if (!inRaw && !inNorm) continue;
    }

    const spec = ruleSpecificity(rule);
    hits.push({ rule, specificity: spec.specificity, tierScore: spec.tierScore });
  }

  if (hits.length === 0) return null;

  hits.sort((a, b) => {
    if (a.tierScore !== b.tierScore) return b.tierScore - a.tierScore;
    if (a.rule.priority !== b.rule.priority) return a.rule.priority - b.rule.priority;
    if (a.rule.evidenceCount !== b.rule.evidenceCount) return b.rule.evidenceCount - a.rule.evidenceCount;
    const approvedA = a.rule.approvedAt ?? '';
    const approvedB = b.rule.approvedAt ?? '';
    if (approvedA !== approvedB) return approvedA < approvedB ? -1 : 1;
    return a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0;
  });

  return hits[0] as ExpenseRuleMatch;
}

/** Pre-fills unposted draft lines using active approved rules only. Never auto-posts or approves anything. */
export function applyExpenseRulesToDraftLines(
  rules: readonly MatchableExpenseRule[],
  regime: AccountingRegime,
  lines: readonly ExpenseCatDraftLineIn[],
  opts: { overwriteExisting?: boolean } = {},
): ExpenseCatAppliedLineOut[] {
  const overwrite = opts.overwriteExisting === true;
  return lines.map((line) => {
    const match = matchExpenseCategorizationRule(rules, regime, line);
    if (!match) {
      return {
        lineNo: line.lineNo,
        matched: false,
        ruleId: null,
        specificity: null,
        priority: null,
        expenseAccountCode: line.expenseAccountCode ?? null,
        vatRateCode: line.vatRateCode ?? null,
        costObject: normalizeCostObjectTag(line.costObject),
        appliedFields: [],
      };
    }

    const appliedFields: Array<'expenseAccountCode' | 'vatRateCode' | 'costObject'> = [];
    let expenseAccountCode = line.expenseAccountCode ?? null;
    if (overwrite || !expenseAccountCode) {
      expenseAccountCode = match.rule.expenseAccountCode;
      appliedFields.push('expenseAccountCode');
    }

    let vatRateCode = line.vatRateCode ?? null;
    if (match.rule.vatRateCode !== null && (overwrite || !vatRateCode)) {
      vatRateCode = match.rule.vatRateCode;
      appliedFields.push('vatRateCode');
    }

    let costObject = normalizeCostObjectTag(line.costObject);
    if (match.rule.costObject !== null && (overwrite || !costObject)) {
      costObject = normalizeCostObjectTag(match.rule.costObject);
      appliedFields.push('costObject');
    }

    return {
      lineNo: line.lineNo,
      matched: true,
      ruleId: match.rule.id,
      specificity: match.specificity,
      priority: match.rule.priority,
      expenseAccountCode,
      vatRateCode,
      costObject,
      appliedFields,
    };
  });
}
