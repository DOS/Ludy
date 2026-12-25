// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic matcher for Wave 51D (Slice 177, #12917):
// Envelope Counterparty History Drawer matched by normalized signer email or 10/13-digit Vietnam MST.
// Zero React imports, 100% AI-off, Decimal money rollups via @ludy/l10n-vn, and fail-closed
// exclusion of confidential hr_contract / meeting_minutes unless already authorized in the loaded list.
import type {
  SignCounterpartyGroup,
  SignRelationshipKind,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import { formatOverdueMoney } from '../../lib/sign-overdue-followup.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';
import {
  VIETNAM_MST_BRANCH_DIGITS,
  VIETNAM_MST_ENTERPRISE_DIGITS,
  extractMstDigitsFromText,
  formatNormalizedMstDigits,
  normalizeMstSearchInput,
} from './envelope-mst-search.ts';

type DecimalValue = InstanceType<typeof Decimal>;

export type CounterpartyHistoryLocale = 'vi' | 'en';
export type CounterpartyHistoryMatchKind = 'email' | 'mst' | 'both';
export type CounterpartyHistoryStatusBucket = 'completed' | 'pending' | 'declined' | 'other';
export type CounterpartyHistoryStatusFilter = 'all' | 'completed' | 'pending' | 'declined';

export interface CounterpartySignerLike {
  readonly name?: string | null | undefined;
  readonly displayName?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole?: string | null | undefined;
  readonly userId?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly mst?: string | null | undefined;
}

export interface CounterpartyHistoryCurrentEnvelope {
  readonly id: string;
  readonly title?: string | null | undefined;
  readonly sourceKind?: string | null | undefined;
  readonly signers?: readonly CounterpartySignerLike[] | null | undefined;
  readonly recipients?: readonly CounterpartySignerLike[] | null | undefined;
  readonly counterpartyName?: string | null | undefined;
  readonly counterpartyEmail?: string | null | undefined;
  readonly counterpartyTaxCode?: string | null | undefined;
  readonly counterpartyMst?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly mst?: string | null | undefined;
}

export interface CounterpartyHistoryEnvelopeCandidate {
  readonly id: string;
  readonly title?: string | null | undefined;
  readonly status: SignEnvelopeStatus;
  readonly sourceKind: string;
  readonly createdAt?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly sentAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly expiredAt?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly chainRootId?: string | null | undefined;
  readonly parentEnvelopeId?: string | null | undefined;
  readonly relationshipKind?: SignRelationshipKind | null | undefined;
  readonly contractValue?: string | null | undefined;
  readonly currency?: string | null | undefined;
  readonly counterpartyName?: string | null | undefined;
  readonly counterpartyEmail?: string | null | undefined;
  readonly counterpartyTaxCode?: string | null | undefined;
  readonly counterpartyMst?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly mst?: string | null | undefined;
  readonly recipients?: readonly CounterpartySignerLike[] | null | undefined;
  readonly signers?: readonly CounterpartySignerLike[] | null | undefined;
  readonly viewerHasAccess?: boolean | undefined;
}

export interface CounterpartyIdentitySummary {
  readonly emails: readonly string[];
  readonly mstDigits: readonly string[];
  readonly formattedMsts: readonly string[];
  readonly primaryName: string | null;
  readonly hasIdentity: boolean;
}

export interface CounterpartyHistoryCurrencyTotal {
  readonly currency: string;
  readonly total: string;
  readonly count: number;
}

export interface CounterpartyHistoryItem {
  readonly envelopeId: string;
  readonly title: string;
  readonly status: SignEnvelopeStatus;
  readonly statusBucket: CounterpartyHistoryStatusBucket;
  readonly sourceKind: string;
  readonly isConfidential: boolean;
  readonly isCurrent: boolean;
  readonly matchedBy: CounterpartyHistoryMatchKind;
  readonly matchedEmails: readonly string[];
  readonly matchedMsts: readonly string[];
  readonly contractValue: string | null;
  readonly currency: string | null;
  readonly chainRootId: string | null;
  readonly relationshipKind: SignRelationshipKind | null;
  readonly activityAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string | null;
  readonly certificateCode: string | null;
}

export interface CounterpartyHistoryCounts {
  readonly total: number;
  readonly completed: number;
  readonly pending: number;
  readonly declined: number;
  readonly other: number;
}

export interface CounterpartyHistoryResult {
  readonly identity: CounterpartyIdentitySummary;
  readonly items: readonly CounterpartyHistoryItem[];
  readonly counts: CounterpartyHistoryCounts;
  readonly completedTotalsByCurrency: readonly CounterpartyHistoryCurrencyTotal[];
  readonly excludedConfidentialCount: number;
}

export interface BuildCounterpartyHistoryOptions {
  /** Include the currently viewed envelope in matched items and rollups (default: true). */
  readonly includeCurrentEnvelope?: boolean | undefined;
  /**
   * Envelope IDs the viewer is already authorized to see in the loaded list.
   * Confidential `hr_contract` and `meeting_minutes` candidates are strictly excluded unless
   * present in this set (or explicitly marked `viewerHasAccess: true` when no set is supplied).
   */
  readonly authorizedEnvelopeIds?: ReadonlySet<string> | readonly string[] | null | undefined;
  /** Optional internal org member emails to ignore when extracting counterparty identity. */
  readonly orgMemberEmails?: readonly string[] | null | undefined;
  /** Optional org's own tax code (MST) to exclude from counterparty MST matching. */
  readonly orgTaxCode?: string | null | undefined;
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PREFIXED_MST_RE =
  /(?:^|[^\p{L}\d])(?:mst|m[aã]\s+s[oố]\s+thu[eế]|tax\s*(?:code|id))\s*[:#-]?\s*(\d(?:[ .]?\d){9})(?:[-\u2013\u2014]?(\d{3}))?(?!\d)/giu;
const ICT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const DEFAULT_CURRENCY = 'VND';

const ICT_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: ICT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function sanitizeText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, '').trim();
}

/**
 * Normalizes a signer or counterparty email address to lowercase trimmed form.
 * Returns `null` when empty or malformed.
 */
export function normalizeCounterpartyEmail(raw: string | null | undefined): string | null {
  const cleaned = sanitizeText(raw).toLowerCase();
  if (!cleaned || !BASIC_EMAIL_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function isValidMstDigits(digits: string): boolean {
  if (digits.length === VIETNAM_MST_ENTERPRISE_DIGITS) {
    return true;
  }
  if (digits.length === VIETNAM_MST_BRANCH_DIGITS) {
    return digits.slice(VIETNAM_MST_ENTERPRISE_DIGITS) !== '000';
  }
  return false;
}

/**
 * Extracts deduplicated 10-digit enterprise or 13-digit branch Vietnam MST digit strings
 * from dedicated tax-code/MST fields (accepting raw formatted digits).
 */
export function extractCounterpartyMstDigits(
  values: ReadonlyArray<string | null | undefined>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const addDigits = (digits: string) => {
    if (isValidMstDigits(digits) && !seen.has(digits)) {
      seen.add(digits);
      result.push(digits);
    }
  };

  for (const raw of values) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const direct = normalizeMstSearchInput(raw);
    if (direct.isMst) {
      addDigits(direct.digits);
    }
    for (const embedded of extractMstDigitsFromText(raw)) {
      addDigits(embedded);
    }
  }

  return result;
}

/**
 * Extracts Vietnam MST digit strings from free text (title, roleLabel, displayName)
 * ONLY when preceded by an explicit `MST`, `Mã số thuế`, or `Tax code` prefix, so phone numbers
 * (e.g. `0901234567`) and dates/contract codes are never misidentified as tax codes.
 */
function extractPrefixedMstDigits(
  values: ReadonlyArray<string | null | undefined>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of values) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const cleaned = raw.normalize('NFC').replace(CONTROL_CHARS_RE, '');
    PREFIXED_MST_RE.lastIndex = 0;
    let match = PREFIXED_MST_RE.exec(cleaned);
    while (match !== null) {
      const baseDigits = (match[1] ?? '').replace(/\D/g, '');
      const branchDigits = (match[2] ?? '').replace(/\D/g, '');
      const digits = branchDigits ? `${baseDigits}${branchDigits}` : baseDigits;
      if (isValidMstDigits(digits) && !seen.has(digits)) {
        seen.add(digits);
        result.push(digits);
      }
      match = PREFIXED_MST_RE.exec(cleaned);
    }
  }

  return result;
}

function collectDedicatedMstStringsFromPeople(people: readonly CounterpartySignerLike[]): string[] {
  const raw: string[] = [];
  for (const person of people) {
    if (person.taxCode) raw.push(person.taxCode);
    if (person.mst) raw.push(person.mst);
  }
  return raw;
}

function collectFreeTextStringsFromPeople(people: readonly CounterpartySignerLike[]): string[] {
  const raw: string[] = [];
  for (const person of people) {
    if (person.roleLabel) raw.push(person.roleLabel);
    if (person.name) raw.push(person.name);
    if (person.displayName) raw.push(person.displayName);
  }
  return raw;
}

function mergeUniqueDigits(
  dedicatedValues: ReadonlyArray<string | null | undefined>,
  freeTextValues: ReadonlyArray<string | null | undefined>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const digits of extractCounterpartyMstDigits(dedicatedValues)) {
    if (!seen.has(digits)) {
      seen.add(digits);
      result.push(digits);
    }
  }
  for (const digits of extractPrefixedMstDigits(freeTextValues)) {
    if (!seen.has(digits)) {
      seen.add(digits);
      result.push(digits);
    }
  }
  return result;
}

function collectSignerPeople(
  source: Pick<CounterpartyHistoryCurrentEnvelope, 'signers' | 'recipients'>,
): readonly CounterpartySignerLike[] {
  const people: CounterpartySignerLike[] = [];
  if (source.signers) {
    for (const signer of source.signers) people.push(signer);
  }
  if (source.recipients) {
    for (const recipient of source.recipients) people.push(recipient);
  }
  return people;
}

/**
 * Extracts normalized counterparty email(s) and Vietnam 10/13-digit MST(s) from the current envelope.
 * Prefers external non-CC signers (`!userId && signerRole !== 'cc'`) when they carry identity,
 * falling back to all signers plus envelope-level metadata.
 */
export function extractCounterpartyIdentities(
  currentEnvelope: CounterpartyHistoryCurrentEnvelope,
  options?: Pick<BuildCounterpartyHistoryOptions, 'orgMemberEmails' | 'orgTaxCode'>,
): CounterpartyIdentitySummary {
  const ignoredEmails = new Set<string>();
  for (const email of options?.orgMemberEmails ?? []) {
    const norm = normalizeCounterpartyEmail(email);
    if (norm) ignoredEmails.add(norm);
  }

  const ignoredMstDigits = new Set<string>(extractCounterpartyMstDigits([options?.orgTaxCode]));
  const isOwnOrgMst = (digits: string): boolean => {
    for (const own of ignoredMstDigits) {
      if (digits === own) return true;
      if (own.length === VIETNAM_MST_ENTERPRISE_DIGITS && digits.startsWith(own)) return true;
      if (digits.length === VIETNAM_MST_ENTERPRISE_DIGITS && own.startsWith(digits)) return true;
    }
    return false;
  };

  const isIgnoredInternal = (person: CounterpartySignerLike): boolean => {
    if (person.userId) return true;
    const norm = normalizeCounterpartyEmail(person.email);
    return norm !== null && ignoredEmails.has(norm);
  };

  const allPeople = collectSignerPeople(currentEnvelope);
  const externalActive = allPeople.filter((p) => p.signerRole !== 'cc' && !isIgnoredInternal(p));

  const emailSet = new Set<string>();
  const emails: string[] = [];
  const pushEmail = (raw: string | null | undefined) => {
    const norm = normalizeCounterpartyEmail(raw);
    if (norm && !ignoredEmails.has(norm) && !emailSet.has(norm)) {
      emailSet.add(norm);
      emails.push(norm);
    }
  };

  pushEmail(currentEnvelope.counterpartyEmail);
  for (const person of externalActive) {
    pushEmail(person.email);
  }

  const rawMstDigits = mergeUniqueDigits(
    [
      currentEnvelope.counterpartyTaxCode,
      currentEnvelope.counterpartyMst,
      currentEnvelope.taxCode,
      currentEnvelope.mst,
      ...collectDedicatedMstStringsFromPeople(externalActive),
    ],
    [...collectFreeTextStringsFromPeople(externalActive), currentEnvelope.title],
  );
  const mstDigits = rawMstDigits.filter((digits) => !isOwnOrgMst(digits));

  const formattedMsts = mstDigits
    .map((digits) => formatNormalizedMstDigits(digits))
    .filter((value): value is string => value !== null);

  const primaryName =
    sanitizeText(currentEnvelope.counterpartyName) ||
    sanitizeText(externalActive[0]?.displayName) ||
    sanitizeText(externalActive[0]?.name) ||
    null;

  return {
    emails,
    mstDigits,
    formattedMsts,
    primaryName,
    hasIdentity: emails.length > 0 || mstDigits.length > 0,
  };
}

/**
 * Maps an envelope status into the drawer's summary buckets (`completed`, `pending`, `declined`, `other`).
 */
export function classifyCounterpartyStatusBucket(
  status: SignEnvelopeStatus,
): CounterpartyHistoryStatusBucket {
  if (status === 'completed') return 'completed';
  if (status === 'sent' || status === 'in_progress') return 'pending';
  if (status === 'declined') return 'declined';
  return 'other';
}

function parseDecimalSafe(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new Decimal(trimmed);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeCurrency(raw: string | null | undefined): string {
  const cleaned = sanitizeText(raw).toUpperCase();
  return cleaned || DEFAULT_CURRENCY;
}

function currencySortRank(currency: string): number {
  if (currency === 'VND') return 0;
  if (currency === 'USD') return 1;
  return 2;
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw || typeof raw !== 'string') return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveActivityAt(candidate: CounterpartyHistoryEnvelopeCandidate): string | null {
  return (
    candidate.completedAt ??
    candidate.declinedAt ??
    candidate.sentAt ??
    candidate.updatedAt ??
    candidate.createdAt ??
    null
  );
}

function matchMsts(
  targetMstDigits: readonly string[],
  candidateMstDigits: readonly string[],
): string[] {
  if (targetMstDigits.length === 0 || candidateMstDigits.length === 0) return [];
  const matched = new Set<string>();
  const result: string[] = [];

  for (const target of targetMstDigits) {
    for (const candidate of candidateMstDigits) {
      const isMatch =
        target.length === VIETNAM_MST_BRANCH_DIGITS
          ? candidate === target
          : candidate === target || candidate.startsWith(target);
      if (isMatch) {
        const formatted = formatNormalizedMstDigits(candidate);
        if (formatted && !matched.has(formatted)) {
          matched.add(formatted);
          result.push(formatted);
        }
      }
    }
  }
  return result;
}

function toAuthorizedIdSet(
  raw: ReadonlySet<string> | readonly string[] | null | undefined,
): ReadonlySet<string> | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Set) return raw;
  return new Set(raw);
}

function canIncludeConfidentialCandidate(
  candidate: CounterpartyHistoryEnvelopeCandidate,
  authorizedIds: ReadonlySet<string> | null,
): boolean {
  if (candidate.viewerHasAccess === false) return false;
  if (authorizedIds !== null) {
    return authorizedIds.has(candidate.id);
  }
  return candidate.viewerHasAccess === true;
}

/**
 * Merges already-authorized envelope summaries (`signApi.listEnvelopes`) with already-authorized
 * counterparty lineage groups (`signApi.getCounterpartyLineage`) into unified history candidates.
 * Never fabricates access: only envelopes returned by those authorized org queries are included.
 */
export function mergeAuthorizedCounterpartyCandidates(
  envelopes: readonly SignEnvelopeSummary[] | null | undefined,
  lineageGroups: readonly SignCounterpartyGroup[] | null | undefined,
): {
  readonly candidates: readonly CounterpartyHistoryEnvelopeCandidate[];
  readonly authorizedIds: ReadonlySet<string>;
} {
  const byId = new Map<string, CounterpartyHistoryEnvelopeCandidate>();
  const authorizedIds = new Set<string>();

  for (const env of envelopes ?? []) {
    const id = sanitizeText(env.id);
    if (!id) continue;
    authorizedIds.add(id);
    byId.set(id, {
      id,
      title: env.title,
      status: env.status,
      sourceKind: env.sourceKind,
      createdAt: env.createdAt,
      updatedAt: env.updatedAt,
      sentAt: env.sentAt,
      completedAt: env.completedAt,
      declinedAt: env.declinedAt ?? null,
      voidedAt: env.voidedAt,
      expiredAt: env.expiredAt,
      certificateCode: env.certificateCode,
      parentEnvelopeId: env.parentEnvelopeId ?? null,
      relationshipKind: env.relationshipKind ?? null,
      recipients: env.recipients ?? [],
      viewerHasAccess: true,
    });
  }

  for (const group of lineageGroups ?? []) {
    const groupEmail = normalizeCounterpartyEmail(group.email);
    const groupName = sanitizeText(group.displayName) || null;
    for (const chain of group.chains ?? []) {
      for (const node of chain.nodes ?? []) {
        const id = sanitizeText(node.id);
        if (!id) continue;
        authorizedIds.add(id);
        const hasNodeSigners =
          node.signerEmails !== undefined || node.signerRoleLabels !== undefined;
        const nodeSigners: CounterpartySignerLike[] = [];
        for (const email of node.signerEmails ?? []) {
          const norm = normalizeCounterpartyEmail(email);
          if (norm) nodeSigners.push({ email: norm, signerRole: 'signer', userId: null });
        }
        for (const roleLabel of node.signerRoleLabels ?? []) {
          const trimmed = sanitizeText(roleLabel);
          if (trimmed) nodeSigners.push({ roleLabel: trimmed, signerRole: 'signer', userId: null });
        }
        const fallbackEmail = hasNodeSigners ? null : groupEmail;
        const fallbackName = hasNodeSigners ? null : groupName;
        const existing = byId.get(id);
        if (existing) {
          byId.set(id, {
            ...existing,
            chainRootId: existing.chainRootId ?? chain.rootEnvelopeId,
            parentEnvelopeId: existing.parentEnvelopeId ?? node.parentEnvelopeId,
            relationshipKind: existing.relationshipKind ?? node.relationshipKind,
            counterpartyEmail: existing.counterpartyEmail ?? fallbackEmail,
            counterpartyName: existing.counterpartyName ?? fallbackName,
            contractValue: existing.contractValue ?? node.contractValue ?? null,
            currency: existing.currency ?? node.currency ?? null,
            completedAt: existing.completedAt ?? node.completedAt ?? null,
            signers:
              nodeSigners.length > 0
                ? [...(existing.signers ?? []), ...nodeSigners]
                : existing.signers,
          });
        } else {
          byId.set(id, {
            id,
            title: node.title,
            status: node.status,
            sourceKind: node.sourceKind,
            chainRootId: chain.rootEnvelopeId,
            parentEnvelopeId: node.parentEnvelopeId,
            relationshipKind: node.relationshipKind,
            createdAt: node.createdAt,
            completedAt: node.completedAt,
            contractValue: node.contractValue,
            currency: node.currency,
            counterpartyEmail: fallbackEmail,
            counterpartyName: fallbackName,
            signers: nodeSigners.length > 0 ? nodeSigners : undefined,
            viewerHasAccess: true,
          });
        }
      }
    }
  }

  return {
    candidates: Array.from(byId.values()),
    authorizedIds,
  };
}

/**
 * Builds the deterministic counterparty contract history for the current envelope.
 * Matches already-authorized org envelopes by normalized signer email or 10/13-digit Vietnam MST,
 * computes status counts and completed Decimal totals grouped by currency, and strictly excludes
 * confidential `hr_contract` / `meeting_minutes` unless the viewer already has access in the loaded list.
 */
export function buildCounterpartyHistory(
  currentEnvelope: CounterpartyHistoryCurrentEnvelope,
  candidates: readonly CounterpartyHistoryEnvelopeCandidate[] | null | undefined,
  options?: BuildCounterpartyHistoryOptions,
): CounterpartyHistoryResult {
  const identity = extractCounterpartyIdentities(currentEnvelope, options);
  const includeCurrent = options?.includeCurrentEnvelope ?? true;
  const authorizedIds = toAuthorizedIdSet(options?.authorizedEnvelopeIds);

  if (!identity.hasIdentity || !candidates || candidates.length === 0) {
    return {
      identity,
      items: [],
      counts: { total: 0, completed: 0, pending: 0, declined: 0, other: 0 },
      completedTotalsByCurrency: [],
      excludedConfidentialCount: 0,
    };
  }

  const targetEmailSet = new Set<string>(identity.emails);
  const ignoredCandidateEmails = new Set<string>();
  for (const email of options?.orgMemberEmails ?? []) {
    const norm = normalizeCounterpartyEmail(email);
    if (norm) ignoredCandidateEmails.add(norm);
  }
  const seenIds = new Set<string>();
  const items: CounterpartyHistoryItem[] = [];
  let excludedConfidentialCount = 0;

  let completed = 0;
  let pending = 0;
  let declined = 0;
  let other = 0;

  const totalsMap = new Map<string, { sum: DecimalValue; count: number }>();

  for (const candidate of candidates) {
    const candidateId = sanitizeText(candidate.id);
    if (!candidateId || seenIds.has(candidateId)) continue;
    seenIds.add(candidateId);

    const isCurrent = candidateId === currentEnvelope.id;
    if (isCurrent && !includeCurrent) continue;

    const candidatePeople = collectSignerPeople(candidate);
    const candidateEmails = new Set<string>();
    const addCandidateEmail = (raw: string | null | undefined) => {
      const norm = normalizeCounterpartyEmail(raw);
      if (norm && !ignoredCandidateEmails.has(norm)) candidateEmails.add(norm);
    };
    addCandidateEmail(candidate.counterpartyEmail);
    for (const person of candidatePeople) {
      addCandidateEmail(person.email);
    }

    const matchedEmails: string[] = [];
    for (const email of candidateEmails) {
      if (targetEmailSet.has(email)) {
        matchedEmails.push(email);
      }
    }

    const candidateMstDigits = mergeUniqueDigits(
      [
        candidate.counterpartyTaxCode,
        candidate.counterpartyMst,
        candidate.taxCode,
        candidate.mst,
        ...collectDedicatedMstStringsFromPeople(candidatePeople),
      ],
      [candidate.counterpartyName, ...collectFreeTextStringsFromPeople(candidatePeople), candidate.title],
    );
    const matchedMsts = matchMsts(identity.mstDigits, candidateMstDigits);

    if (matchedEmails.length === 0 && matchedMsts.length === 0) {
      continue;
    }

    const isConfidential = isConfidentialSignSourceKind(candidate.sourceKind);
    if (isConfidential && !canIncludeConfidentialCandidate(candidate, authorizedIds)) {
      excludedConfidentialCount += 1;
      continue;
    }

    const matchedBy: CounterpartyHistoryMatchKind =
      matchedEmails.length > 0 && matchedMsts.length > 0
        ? 'both'
        : matchedEmails.length > 0
          ? 'email'
          : 'mst';

    const statusBucket = classifyCounterpartyStatusBucket(candidate.status);
    if (statusBucket === 'completed') completed += 1;
    else if (statusBucket === 'pending') pending += 1;
    else if (statusBucket === 'declined') declined += 1;
    else other += 1;

    const parsedValue = parseDecimalSafe(candidate.contractValue);
    const normalizedCurrency = parsedValue ? normalizeCurrency(candidate.currency) : null;

    items.push({
      envelopeId: candidateId,
      title: sanitizeText(candidate.title) || candidateId,
      status: candidate.status,
      statusBucket,
      sourceKind: candidate.sourceKind,
      isConfidential,
      isCurrent,
      matchedBy,
      matchedEmails,
      matchedMsts,
      contractValue: parsedValue ? parsedValue.toFixed() : null,
      currency: normalizedCurrency,
      chainRootId: sanitizeText(candidate.chainRootId) || null,
      relationshipKind: candidate.relationshipKind ?? null,
      activityAt: resolveActivityAt(candidate),
      completedAt: candidate.completedAt ?? null,
      createdAt: candidate.createdAt ?? null,
      certificateCode: sanitizeText(candidate.certificateCode) || null,
    });
  }

  items.sort((a, b) => {
    const diff = parseTimestampMs(b.activityAt) - parseTimestampMs(a.activityAt);
    if (diff !== 0) return diff;
    return a.envelopeId.localeCompare(b.envelopeId);
  });

  // Count one completed value per lineage chain (latest matched completed valued node) so
  // amendments/renewals that restate a master contract's value are never double-counted.
  const countedChains = new Set<string>();
  for (const item of items) {
    if (item.statusBucket !== 'completed' || !item.contractValue || !item.currency) continue;
    const chainKey = item.chainRootId ?? item.envelopeId;
    if (countedChains.has(chainKey)) continue;
    const parsedValue = parseDecimalSafe(item.contractValue);
    if (!parsedValue) continue;
    countedChains.add(chainKey);
    const prev = totalsMap.get(item.currency);
    if (prev) {
      totalsMap.set(item.currency, {
        sum: prev.sum.plus(parsedValue),
        count: prev.count + 1,
      });
    } else {
      totalsMap.set(item.currency, {
        sum: parsedValue,
        count: 1,
      });
    }
  }

  const completedTotalsByCurrency: CounterpartyHistoryCurrencyTotal[] = Array.from(totalsMap.entries())
    .sort(([currA], [currB]) => {
      const rankDiff = currencySortRank(currA) - currencySortRank(currB);
      return rankDiff !== 0 ? rankDiff : currA.localeCompare(currB);
    })
    .map(([currency, entry]) => ({
      currency,
      total: entry.sum.toFixed(),
      count: entry.count,
    }));

  return {
    identity,
    items,
    counts: {
      total: items.length,
      completed,
      pending,
      declined,
      other,
    },
    completedTotalsByCurrency,
    excludedConfidentialCount,
  };
}

export function filterCounterpartyHistoryItems(
  items: readonly CounterpartyHistoryItem[],
  filter: CounterpartyHistoryStatusFilter,
): CounterpartyHistoryItem[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => item.statusBucket === filter);
}

export function formatCounterpartyCurrencyTotals(
  totals: readonly CounterpartyHistoryCurrencyTotal[],
  locale: CounterpartyHistoryLocale,
  emptyLabel: string,
): string {
  if (totals.length === 0) return emptyLabel;
  return totals.map((entry) => formatOverdueMoney(entry.total, entry.currency, locale)).join(' + ');
}

export function formatCounterpartyDateDisplay(
  iso: string | null | undefined,
  locale: CounterpartyHistoryLocale,
): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const parts = ICT_DATE_FORMATTER.formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  if (!y || !m || !d) return null;
  return locale === 'en' ? `${y}-${m}-${d}` : `${d}/${m}/${y}`;
}
