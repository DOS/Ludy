// SPDX-License-Identifier: AGPL-3.0-only
// Permission-scoped Contract Vault full-text search & deterministic portfolio summary for eSign (Slice 5a #4439, Slice 7c-4 #6023).
// Strictly enforces org_app_on(org_id, 'sign'), hr_contract confidentiality (owner, admin, or created_by only),
// and ADR-0047 meeting_minutes reader visibility (both in SQL WHERE and JS defense-in-depth).
// Searches ONLY human-confirmed obligations (o.status = 'confirmed'; unconfirmed proposal_json is never read),
// extracted per-page PDF/DOCX text (Docs 1..5), Playbook/KYC findings, completed AI clause summaries,
// sender shared summaries, and envelope titles/subjects, with 100% AI-off parity.
import { sql, type SelectQueryBuilder } from 'kysely';
import type { Database, MemberRole, SignEnvelopeStatus, SignSourceKind } from '@ludy/db';
import {
  SIGN_MAX_PAGES,
  SIGN_VAULT_CANDIDATES_MAX,
  vietnamToday,
  zSignVaultPortfolioSummaryInput,
  zSignVaultSearchInput,
  type SignVaultCurrencyAmount,
  type SignVaultExpiryBucket,
  type SignVaultMatchItem,
  type SignVaultMatchSnippet,
  type SignVaultPortfolioCurrencySummary,
  type SignVaultPortfolioSummaryResult,
  type SignVaultSearchResult,
  type SignVaultSnippetKind,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { isValidCalendarDate, money, toMoney } from '@ludy/l10n-vn';
import { applyEnvelopeVisibilityFilter, canAccessEnvelopeRow } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import { addDaysIso } from './obligations.ts';
import { listActivePlaybookRuleSpecsOnTrx, loadFreshPlaybookFindingsByEnvelope } from './playbook.ts';
import { parseSharedSummary, resolvePrimaryEnvelopeDocMap, type SignQueryList } from './shared.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const VAULT_FTS_ENVELOPE_LIMIT = 80;
const VAULT_FTS_PAGE_LIMIT = 80;
const SNIPPET_EXCERPT_MAX = 400;
const SNIPPETS_PER_ENVELOPE_MAX = 6;
const FORMAT_CONTROL_RE = /\p{Cf}+/gu;

const STOP_WORDS: ReadonlySet<string> = new Set([
  'hop',
  'dong',
  'nao',
  'la',
  'gi',
  'co',
  'cua',
  'trong',
  'cho',
  'voi',
  'nhung',
  'cac',
  'bao',
  'nhieu',
  'khi',
  'o',
  'dau',
  've',
  'va',
  'hay',
  'hoac',
  'duoc',
  'da',
  'dang',
  'se',
  'nay',
  'do',
  'mot',
  'tim',
  'kiem',
  'hoi',
  'vy',
  'kho',
  'ho',
  'so',
  'dieu',
  'khoan',
  'muc',
  'quy',
  'dinh',
  'theo',
  'ben',
  'which',
  'what',
  'where',
  'when',
  'who',
  'how',
  'many',
  'much',
  'are',
  'is',
  'was',
  'were',
  'the',
  'this',
  'that',
  'these',
  'those',
  'in',
  'on',
  'at',
  'for',
  'with',
  'from',
  'about',
  'into',
  'any',
  'all',
  'our',
  'contract',
  'contracts',
  'agreement',
  'agreements',
  'envelope',
  'envelopes',
  'clause',
  'clauses',
  'term',
  'terms',
]);

const RENEWAL_INTENT_TOKENS: ReadonlySet<string> = new Set([
  'gia',
  'han',
  'het',
  'hieu',
  'luc',
  'bao',
  'truoc',
  'tu',
  'quy',
  'thang',
  'nam',
  'sap',
  'expire',
  'expires',
  'expiring',
  'expiry',
  'expiration',
  'renew',
  'renewal',
  'renews',
  'auto',
  'quarter',
  'month',
  'year',
  'notice',
  'soon',
]);

const VALUE_INTENT_TOKENS: ReadonlySet<string> = new Set([
  'gia',
  'tri',
  'value',
  'amount',
  'total',
  'vnd',
  'usd',
]);

const OBLIGATION_INTENT_TOKENS: ReadonlySet<string> = new Set([
  'nghia',
  'vu',
  'ban',
  'giao',
  'nghiem',
  'thu',
  'chot',
  'cam',
  'ket',
  'obligation',
  'obligations',
  'deliverable',
  'deliverables',
  'milestone',
  'due',
  'overdue',
  'deadline',
]);

export interface SignVaultPageTextInput {
  docIndex: number;
  pageNumber: number;
  globalPageNumber: number;
  pageText: string;
}

export interface SignVaultPlaybookFindingInput {
  ruleTitle: string;
  severity: string;
  verdict: string;
  rationale: string;
  pageNumber: number | null;
  quoteExcerpt: string | null;
  manualNote?: string | null;
}

export interface SignVaultKycFindingInput {
  status: string;
  documentKind: string;
  expectedEntityName: string | null;
  expectedTaxCode: string | null;
  extractedTaxCodes: readonly string[];
  extractedNationalIds: readonly string[];
  detailSummary: string;
  manualNote?: string | null;
}

export interface SignVaultCandidateInput {
  envelopeId: string;
  title: string;
  subject: string | null;
  status: SignEnvelopeStatus;
  sourceKind: SignSourceKind;
  pageCount: number | null;
  completedAt: string | null;
  updatedAt: string;
  sharedSummaryJson: unknown;
  obligation: {
    counterpartyName: string | null;
    counterpartyTaxCode?: string | null | undefined;
    effectiveDate: string | null;
    expiryDate: string | null;
    renewalNoticeDays: number | null;
    autoRenew: boolean;
    contractValue: string | null;
    currency: string | null;
    obligationsJson: unknown;
  } | null;
  analysis: {
    summaryText: string | null;
    riskClausesJson: unknown;
  } | null;
  pageTexts?: readonly SignVaultPageTextInput[] | undefined;
  playbookFindings?: readonly SignVaultPlaybookFindingInput[] | undefined;
  kycFindings?: readonly SignVaultKycFindingInput[] | undefined;
}

function stripFormatControl(value: string): string {
  return value.replace(FORMAT_CONTROL_RE, '');
}

function cleanExcerpt(value: string, max = SNIPPET_EXCERPT_MAX): string {
  const one = stripFormatControl(value)
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(one);
  return points.length <= max ? one : points.slice(0, max).join('').trimEnd();
}

export function foldVaultSearchText(value: string): string {
  return stripFormatControl(value.normalize('NFKC'))
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeExactText(value: string): string {
  return stripFormatControl(value)
    .normalize('NFKC')
    .normalize('NFC')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function joinColonParts(left: string, right: string): string {
  if (left && right) return `${left}: ${right}`;
  return left || right;
}

function extractPageMatchWindow(rawPageText: string, parsed: ParsedVaultQuery, max = SNIPPET_EXCERPT_MAX): string {
  const cleaned = stripFormatControl(rawPageText)
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= max) return cleaned;

  const searchTerms = [
    ...(parsed.foldedPhrase.length >= 3 ? [parsed.foldedPhrase] : []),
    ...parsed.entityFoldedTokens,
    ...parsed.foldedTokens,
  ].filter(Boolean);

  // Scan in overlapping <= 4096-char slices so we only build a per-char index map
  // on the first matching chunk rather than normalizing an entire 200k-char page.
  const CHUNK_SIZE = 4096;
  const CHUNK_STEP = 3500;
  let chunkStart = 0;
  let chunkEnd = Math.min(cleaned.length, CHUNK_SIZE);
  let foundChunk = false;

  if (searchTerms.length > 0) {
    for (let pos = 0; pos < cleaned.length; pos += CHUNK_STEP) {
      const endPos = Math.min(cleaned.length, pos + CHUNK_SIZE);
      const foldedChunk = foldVaultSearchText(cleaned.slice(pos, endPos));
      if (searchTerms.some((term) => foldedChunk.includes(term))) {
        chunkStart = pos;
        chunkEnd = endPos;
        foundChunk = true;
        break;
      }
      if (endPos >= cleaned.length) break;
    }
  }

  if (!foundChunk) {
    return cleanExcerpt(cleaned, max);
  }

  const targetSlice = cleaned.slice(chunkStart, chunkEnd);
  const foldedChars: string[] = [];
  const rawIndexMap: number[] = [];
  for (let i = 0; i < targetSlice.length; i += 1) {
    const ch = targetSlice[i]!;
    const folded = foldVaultSearchText(ch);
    if (folded) {
      for (const fc of folded) {
        foldedChars.push(fc);
        rawIndexMap.push(chunkStart + i);
      }
    } else if (foldedChars.length > 0 && foldedChars[foldedChars.length - 1] !== ' ') {
      foldedChars.push(' ');
      rawIndexMap.push(chunkStart + i);
    }
  }
  const foldedFlat = foldedChars.join('');

  let matchFoldIdx = -1;
  for (const term of searchTerms) {
    const idx = foldedFlat.indexOf(term);
    if (idx >= 0) {
      matchFoldIdx = idx;
      break;
    }
  }

  if (matchFoldIdx < 0) {
    return cleanExcerpt(cleaned, max);
  }

  const rawCenter = rawIndexMap[matchFoldIdx] ?? 0;
  let start = Math.max(0, rawCenter - Math.floor(max / 3));
  let end = Math.min(cleaned.length, start + max);
  if (end - start < max && start > 0) {
    start = Math.max(0, end - max);
  }
  if (start > 0) {
    const nextSpace = cleaned.indexOf(' ', start);
    if (nextSpace > start && nextSpace - start < 24) {
      start = nextSpace + 1;
    }
  }
  if (end < cleaned.length) {
    const prevSpace = cleaned.lastIndexOf(' ', end);
    if (prevSpace > start + Math.floor(max / 2)) {
      end = prevSpace;
    }
  }
  const slice = cleaned.slice(start, end).trim();
  if (!slice) return cleanExcerpt(cleaned, max);
  return cleanExcerpt(slice, max);
}

export interface ParsedVaultQuery {
  exactPhrase: string;
  foldedPhrase: string;
  exactTokens: string[];
  foldedTokens: string[];
  entityFoldedTokens: string[];
  hasRenewalIntent: boolean;
  hasValueIntent: boolean;
  hasObligationIntent: boolean;
}

export function parseSignVaultQuery(question: string): ParsedVaultQuery {
  const exactPhrase = normalizeExactText(question);
  const foldedPhrase = foldVaultSearchText(question);
  const rawExact = exactPhrase ? exactPhrase.split(' ').filter((t) => t.length >= 2) : [];
  const rawFolded = foldedPhrase ? foldedPhrase.split(' ').filter((t) => t.length >= 2) : [];

  const hasRenewalPhrase =
    /\b(?:het han|gia han|bao truoc|tu dong gia han|sap den han|expir|renew|auto renew|this quarter|quy nay|thang nay)\b/.test(
      foldedPhrase,
    );
  const hasValuePhrase =
    /\b(?:gia tri|thanh toan|phat cham|tien phat|dat coc|tam ung|contract value|payment|penalty|late fee)\b/.test(
      foldedPhrase,
    );
  const hasObligationPhrase =
    /\b(?:nghia vu|ban giao|nghiem thu|qua han|han chot|obligation|deliverable|milestone|overdue|due date)\b/.test(
      foldedPhrase,
    );

  const nonStopExact: string[] = [];
  const nonStopFolded: string[] = [];
  for (let i = 0; i < rawFolded.length; i += 1) {
    const ft = rawFolded[i]!;
    const et = rawExact[i] ?? ft;
    if (!STOP_WORDS.has(ft)) {
      nonStopFolded.push(ft);
      nonStopExact.push(et);
    }
  }

  const exactTokens = [...new Set(nonStopExact.length > 0 ? nonStopExact : rawExact)];
  const foldedTokens = [...new Set(nonStopFolded.length > 0 ? nonStopFolded : rawFolded)];

  const hasRenewalIntent =
    hasRenewalPhrase || foldedTokens.some((t) => RENEWAL_INTENT_TOKENS.has(t));
  const hasValueIntent =
    hasValuePhrase || foldedTokens.some((t) => VALUE_INTENT_TOKENS.has(t));
  const hasObligationIntent =
    hasObligationPhrase || foldedTokens.some((t) => OBLIGATION_INTENT_TOKENS.has(t));

  const entityFoldedTokens = foldedTokens.filter(
    (t) =>
      !RENEWAL_INTENT_TOKENS.has(t) &&
      !VALUE_INTENT_TOKENS.has(t) &&
      !OBLIGATION_INTENT_TOKENS.has(t),
  );

  return {
    exactPhrase,
    foldedPhrase,
    exactTokens,
    foldedTokens,
    entityFoldedTokens,
    hasRenewalIntent,
    hasValueIntent,
    hasObligationIntent,
  };
}

function formatMoneySafe(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    return toMoney(money(trimmed));
  } catch {
    return null;
  }
}

function dateOrNull(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) return raw.toISOString().slice(0, 10);
  const s = String(raw).trim().slice(0, 10);
  return isValidCalendarDate(s) ? s : null;
}

function isoOrNull(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  return new Date(raw).toISOString();
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return raw;
}

function validPage(value: unknown, maxPage: number | null): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null;
  const cap = maxPage ?? SIGN_MAX_PAGES;
  return value <= cap ? value : null;
}

interface SearchableSegment {
  kind: SignVaultSnippetKind;
  pageNumber: number | null;
  docIndex?: number | null;
  docPageNumber?: number | null;
  rawPageText?: string;
  excerpt: string;
  searchText: string;
  weight: number;
  intentTag: 'renewal' | 'value' | 'obligation' | 'general';
}

function buildSearchableSegments(cand: SignVaultCandidateInput): SearchableSegment[] {
  const segments: SearchableSegment[] = [];
  const cleanTitle = cleanExcerpt(cand.title, 300);
  if (cleanTitle) {
    const subj = cand.subject ? cleanExcerpt(cand.subject, 200) : '';
    segments.push({
      kind: 'title',
      pageNumber: null,
      excerpt: cleanTitle,
      searchText: subj ? `${cleanTitle} ${subj}` : cleanTitle,
      weight: 2,
      intentTag: 'general',
    });
  }

  const obl = cand.obligation;
  if (obl) {
    if (obl.counterpartyName) {
      const cp = cleanExcerpt(obl.counterpartyName, 300);
      if (cp) {
        segments.push({
          kind: 'counterparty',
          pageNumber: null,
          excerpt: cp,
          searchText: cp,
          weight: 2,
          intentTag: 'general',
        });
      }
    }

    if (obl.counterpartyTaxCode) {
      const mst = cleanExcerpt(obl.counterpartyTaxCode, 32);
      if (mst) {
        const hyphenated = mst.length === 13 ? `${mst.slice(0, 10)}-${mst.slice(10)}` : '';
        segments.push({
          kind: 'counterparty',
          pageNumber: null,
          excerpt: `MST ${mst}`,
          searchText: hyphenated ? `MST ${mst} ${hyphenated}` : `MST ${mst}`,
          weight: 3,
          intentTag: 'general',
        });
      }
    }

    const termParts: string[] = [];
    if (obl.effectiveDate) termParts.push(`effective ${obl.effectiveDate}`);
    if (obl.expiryDate) termParts.push(`expiry ${obl.expiryDate}`);
    if (obl.renewalNoticeDays !== null) termParts.push(`notice ${obl.renewalNoticeDays} days`);
    if (obl.autoRenew) termParts.push('auto-renew true');
    const formattedVal = formatMoneySafe(obl.contractValue);
    if (formattedVal) termParts.push(`value ${formattedVal} ${obl.currency ?? 'VND'}`);

    if (termParts.length > 0) {
      const termSummary = cleanExcerpt(termParts.join(' | '), SNIPPET_EXCERPT_MAX);
      segments.push({
        kind: 'obligation',
        pageNumber: null,
        excerpt: termSummary,
        searchText: termSummary,
        weight: 2,
        intentTag: obl.expiryDate || obl.autoRenew || obl.renewalNoticeDays !== null ? 'renewal' : 'value',
      });
    }

    const items = parseJsonSafe(obl.obligationsJson);
    if (Array.isArray(items)) {
      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const rec = rawItem as Record<string, unknown>;
        const title = typeof rec.title === 'string' ? cleanExcerpt(rec.title, 260) : '';
        if (!title) continue;
        const due = typeof rec.dueDate === 'string' && isValidCalendarDate(rec.dueDate.trim()) ? rec.dueDate.trim() : null;
        const status = rec.status === 'completed' ? 'completed' : 'pending';
        const quote = typeof rec.quoteExcerpt === 'string' ? cleanExcerpt(rec.quoteExcerpt, 300) : '';
        const pageNumber = validPage(rec.pageNumber, cand.pageCount);
        const excerpt = quote
          ? quote
          : cleanExcerpt(`${title}${due ? ` (${due}, ${status})` : ` (${status})`}`, SNIPPET_EXCERPT_MAX);
        segments.push({
          kind: 'obligation',
          pageNumber,
          excerpt,
          searchText: `${title} ${due ?? ''} ${status} ${quote}`,
          weight: 2,
          intentTag: 'obligation',
        });
      }
    }
  }

  const shared = parseSharedSummary(cand.sharedSummaryJson, cand.pageCount);
  if (shared) {
    if (shared.summaryText && shared.summaryText.trim()) {
      const text = cleanExcerpt(shared.summaryText, SNIPPET_EXCERPT_MAX);
      if (text) {
        segments.push({
          kind: 'shared_summary',
          pageNumber: null,
          excerpt: text,
          searchText: text,
          weight: 1,
          intentTag: 'general',
        });
      }
    }
    for (const kt of shared.keyTerms) {
      const label = cleanExcerpt(kt.label, 120);
      const val = cleanExcerpt(kt.value, 260);
      const quote = kt.quoteExcerpt ? cleanExcerpt(kt.quoteExcerpt, 300) : '';
      if (!label && !val && !quote) continue;
      const pageNumber = validPage(kt.pageNumber, cand.pageCount);
      const combined = cleanExcerpt(joinColonParts(label, val) || quote, SNIPPET_EXCERPT_MAX);
      const excerpt = quote ? cleanExcerpt(`${combined} - ${quote}`, SNIPPET_EXCERPT_MAX) : combined;
      segments.push({
        kind: 'shared_summary',
        pageNumber,
        excerpt,
        searchText: `${label} ${val} ${quote}`.trim(),
        weight: 1,
        intentTag: 'general',
      });
    }
  }

  if (cand.analysis) {
    const clauses = parseJsonSafe(cand.analysis.riskClausesJson);
    if (Array.isArray(clauses)) {
      for (const rawClause of clauses) {
        if (!rawClause || typeof rawClause !== 'object') continue;
        const c = rawClause as Record<string, unknown>;
        const quote = typeof c.quote === 'string' ? cleanExcerpt(c.quote, SNIPPET_EXCERPT_MAX) : '';
        const title = typeof c.title === 'string' ? cleanExcerpt(c.title, 200) : '';
        const explanation = typeof c.explanation === 'string' ? cleanExcerpt(c.explanation, 300) : '';
        const excerpt = quote || cleanExcerpt(joinColonParts(title, explanation), SNIPPET_EXCERPT_MAX);
        if (!excerpt) continue;
        const pageNumber = validPage(c.pageNumber, cand.pageCount);
        segments.push({
          kind: 'clause',
          pageNumber,
          excerpt,
          searchText: `${title} ${quote} ${explanation}`,
          weight: 2,
          intentTag: 'value',
        });
      }
    }
    if (cand.analysis.summaryText && cand.analysis.summaryText.trim()) {
      const summary = cleanExcerpt(cand.analysis.summaryText, SNIPPET_EXCERPT_MAX);
      if (summary) {
        segments.push({
          kind: 'summary',
          pageNumber: null,
          excerpt: summary,
          searchText: summary,
          weight: 1,
          intentTag: 'general',
        });
      }
    }
  }

  if (cand.pageTexts && cand.pageTexts.length > 0) {
    for (const pt of cand.pageTexts) {
      const trimmed = pt.pageText.trim();
      if (!trimmed) continue;
      const globalPage = validPage(pt.globalPageNumber, cand.pageCount ?? SIGN_MAX_PAGES) ?? validPage(pt.pageNumber, SIGN_MAX_PAGES);
      const docPage = validPage(pt.pageNumber, SIGN_MAX_PAGES);
      if (globalPage === null) continue;
      segments.push({
        kind: 'page_text',
        pageNumber: globalPage,
        docIndex: pt.docIndex >= 1 && pt.docIndex <= 5 ? pt.docIndex : 1,
        docPageNumber: docPage ?? globalPage,
        rawPageText: trimmed,
        excerpt: cleanExcerpt(trimmed, SNIPPET_EXCERPT_MAX),
        searchText: trimmed,
        weight: 2,
        intentTag: 'general',
      });
    }
  }

  if (cand.playbookFindings && cand.playbookFindings.length > 0) {
    for (const pf of cand.playbookFindings) {
      const title = cleanExcerpt(pf.ruleTitle, 160);
      const quote = pf.quoteExcerpt ? cleanExcerpt(pf.quoteExcerpt, 240) : '';
      const rationale = cleanExcerpt(pf.rationale, 240);
      const body = quote || rationale;
      const header = title ? `[${pf.verdict.toUpperCase()}] ${title}` : `[${pf.verdict.toUpperCase()}]`;
      const excerpt = cleanExcerpt(joinColonParts(header, body), SNIPPET_EXCERPT_MAX);
      if (!excerpt) continue;
      const pageNumber = validPage(pf.pageNumber, cand.pageCount);
      segments.push({
        kind: 'playbook',
        pageNumber,
        excerpt,
        searchText: `${pf.ruleTitle} ${pf.severity} ${pf.verdict} ${pf.rationale} ${pf.quoteExcerpt ?? ''} ${pf.manualNote ?? ''}`,
        weight: 2,
        intentTag: 'general',
      });
    }
  }

  if (cand.kycFindings && cand.kycFindings.length > 0) {
    for (const kf of cand.kycFindings) {
      const parts = [
        `KYC ${kf.status} (${kf.documentKind})`,
        kf.expectedEntityName ? `entity ${kf.expectedEntityName}` : '',
        kf.expectedTaxCode ? `MST ${kf.expectedTaxCode}` : '',
        kf.detailSummary,
        kf.manualNote ?? '',
      ].filter(Boolean);
      const excerpt = cleanExcerpt(parts.join(' - '), SNIPPET_EXCERPT_MAX);
      if (!excerpt) continue;
      segments.push({
        kind: 'playbook',
        pageNumber: null,
        excerpt,
        searchText: `${kf.status} ${kf.documentKind} ${kf.expectedEntityName ?? ''} ${kf.expectedTaxCode ?? ''} ${kf.extractedTaxCodes.join(' ')} ${kf.extractedNationalIds.join(' ')} ${kf.detailSummary} ${kf.manualNote ?? ''}`,
        weight: 2,
        intentTag: 'general',
      });
    }
  }

  return segments;
}

export function scoreSignVaultCandidates(
  candidates: readonly SignVaultCandidateInput[],
  question: string,
  limit = SIGN_VAULT_CANDIDATES_MAX,
): SignVaultMatchItem[] {
  const parsed = parseSignVaultQuery(question);
  if (!parsed.foldedPhrase) return [];

  const matched: SignVaultMatchItem[] = [];

  for (const cand of candidates) {
    const segments = buildSearchableSegments(cand);
    if (segments.length === 0) continue;

    let totalScore = 0;
    const matchedEntityTokens = new Set<string>();
    const scoredSnippets: Array<{ score: number; snippet: SignVaultMatchSnippet }> = [];

    for (const seg of segments) {
      const exactSeg = normalizeExactText(seg.searchText);
      const foldedSeg = foldVaultSearchText(seg.searchText);
      let segScore = 0;

      if (parsed.exactPhrase.length >= 3 && exactSeg.includes(parsed.exactPhrase)) {
        segScore += 12 * seg.weight;
      } else if (parsed.foldedPhrase.length >= 3 && foldedSeg.includes(parsed.foldedPhrase)) {
        segScore += 10 * seg.weight;
      }

      for (const et of parsed.exactTokens) {
        if (exactSeg.includes(et)) {
          segScore += 4 * seg.weight;
        }
      }

      for (const ft of parsed.foldedTokens) {
        if (foldedSeg.includes(ft)) {
          segScore += 3 * seg.weight;
          if (parsed.entityFoldedTokens.includes(ft)) {
            matchedEntityTokens.add(ft);
          }
        }
      }

      if (parsed.hasRenewalIntent && seg.intentTag === 'renewal') {
        segScore += 5;
      }
      if (parsed.hasValueIntent && seg.intentTag === 'value' && cand.obligation?.contractValue) {
        segScore += 4;
      }
      if (parsed.hasObligationIntent && seg.intentTag === 'obligation') {
        segScore += 5;
      }

      if (segScore > 0) {
        totalScore += segScore;
        const snippetExcerpt =
          seg.kind === 'page_text' && seg.rawPageText
            ? extractPageMatchWindow(seg.rawPageText, parsed, SNIPPET_EXCERPT_MAX)
            : seg.excerpt;
        scoredSnippets.push({
          score: segScore,
          snippet: {
            kind: seg.kind,
            pageNumber: seg.pageNumber,
            ...(seg.kind === 'page_text' && seg.docIndex !== undefined
              ? { docIndex: seg.docIndex, docPageNumber: seg.docPageNumber ?? seg.pageNumber }
              : {}),
            excerpt: snippetExcerpt || seg.excerpt,
          },
        });
      }
    }

    // When the question names specific non-intent entities/terms (e.g. a counterparty or keyword),
    // require at least one entity token to match so intent-only bonuses never leak unrelated contracts.
    if (parsed.entityFoldedTokens.length > 0 && matchedEntityTokens.size === 0) {
      continue;
    }

    if (totalScore <= 0) continue;

    if (cand.status === 'completed') {
      totalScore += 2;
    } else if (cand.status === 'sent' || cand.status === 'in_progress') {
      totalScore += 1;
    }

    scoredSnippets.sort((a, b) => b.score - a.score);
    const seenExcerpts = new Set<string>();
    const topSnippets: SignVaultMatchSnippet[] = [];
    for (const entry of scoredSnippets) {
      const dedupeKey = `${entry.snippet.kind}:${entry.snippet.docIndex ?? 'none'}:${entry.snippet.pageNumber ?? 'none'}:${entry.snippet.excerpt}`;
      if (seenExcerpts.has(dedupeKey)) continue;
      seenExcerpts.add(dedupeKey);
      topSnippets.push(entry.snippet);
      if (topSnippets.length >= SNIPPETS_PER_ENVELOPE_MAX) break;
    }

    const obl = cand.obligation;
    const formattedValue = formatMoneySafe(obl?.contractValue);
    matched.push({
      envelopeId: cand.envelopeId,
      title: cleanExcerpt(cand.title, 300),
      status: cand.status,
      sourceKind: cand.sourceKind,
      pageCount: cand.pageCount,
      completedAt: cand.completedAt,
      updatedAt: cand.updatedAt,
      counterpartyName: obl?.counterpartyName ? cleanExcerpt(obl.counterpartyName, 300) : null,
      counterpartyTaxCode: obl?.counterpartyTaxCode ?? null,
      effectiveDate: obl?.effectiveDate ?? null,
      expiryDate: obl?.expiryDate ?? null,
      renewalNoticeDays: obl?.renewalNoticeDays ?? null,
      autoRenew: Boolean(obl?.autoRenew),
      contractValue: formattedValue,
      currency: obl?.currency ?? null,
      score: totalScore,
      snippets: topSnippets,
    });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aComp = a.completedAt ?? '';
    const bComp = b.completedAt ?? '';
    if (bComp !== aComp) return bComp < aComp ? -1 : 1;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt < a.updatedAt ? -1 : 1;
    return a.envelopeId < b.envelopeId ? -1 : a.envelopeId > b.envelopeId ? 1 : 0;
  });

  return matched.slice(0, Math.min(SIGN_VAULT_CANDIDATES_MAX, Math.max(1, limit)));
}

function assertUser(ctx: QueryContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can search the contract vault');
  }
  return ctx.actor.userId;
}

async function assertSignAppOn(ctx: QueryContext): Promise<void> {
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled
  `.execute(ctx.trx);
  if (!appRows[0]?.enabled) {
    throw new DomainError('MODULE_OFF', 404, 'Ứng dụng sign chưa được bật cho công ty này', {
      module: 'sign',
    });
  }
}

function applyVaultAccessibilitySql<O>(
  query: SelectQueryBuilder<Database, 'ludy_sign.envelope', O>,
  ctx: QueryContext,
  currentUserId: string,
): SelectQueryBuilder<Database, 'ludy_sign.envelope', O> {
  let q = applyEnvelopeVisibilityFilter(query, ctx);
  q = applyMeetingMinutesVisibilityFilter(q, ctx);
  return q.where((eb) =>
    eb.or([
      eb('source_kind', '!=', 'meeting_minutes'),
      eb('source_id', 'is not', null),
      eb.and([eb('status', '=', 'completed'), eb('created_by', '=', currentUserId)]),
    ]),
  );
}

function isEnvelopeRowAccessibleJs(
  ctx: QueryContext,
  currentUserId: string,
  row: { source_kind: SignSourceKind | string; source_id: string | null; status: string; created_by: string },
): boolean {
  if (!canAccessEnvelopeRow(ctx, row)) return false;
  if (
    row.source_kind === 'meeting_minutes' &&
    !row.source_id &&
    (row.status !== 'completed' || currentUserId !== row.created_by)
  ) {
    return false;
  }
  return true;
}

function parseKycFindingsForVault(status: string, raw: unknown): SignVaultKycFindingInput | null {
  const parsed = parseJsonSafe(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const documentKind = typeof rec.documentKind === 'string' ? rec.documentKind : 'other';
  const expectedEntityName = typeof rec.expectedEntityName === 'string' ? rec.expectedEntityName : null;
  const expectedTaxCode = typeof rec.expectedTaxCode === 'string' ? rec.expectedTaxCode : null;
  const extractedTaxCodes = Array.isArray(rec.extractedTaxCodes)
    ? rec.extractedTaxCodes.filter((x): x is string => typeof x === 'string')
    : [];
  const extractedNationalIds = Array.isArray(rec.extractedNationalIds)
    ? rec.extractedNationalIds.filter((x): x is string => typeof x === 'string')
    : [];
  const manualNote = typeof rec.manualNote === 'string' ? rec.manualNote : null;
  const checks = Array.isArray(rec.deterministicChecks) ? rec.deterministicChecks : [];
  const details = checks
    .map((c) => {
      if (!c || typeof c !== 'object') return '';
      const cr = c as Record<string, unknown>;
      return typeof cr.detail === 'string' ? cr.detail : '';
    })
    .filter(Boolean);
  return {
    status,
    documentKind,
    expectedEntityName,
    expectedTaxCode,
    extractedTaxCodes,
    extractedNationalIds,
    detailSummary: details.slice(0, 3).join('; '),
    manualNote,
  };
}

export const vaultSearch = defineQuery({
  name: 'sign.vault.search',
  input: zSignVaultSearchInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignVaultSearchResult> => {
    const currentUserId = assertUser(ctx);
    await assertSignAppOn(ctx);

    const parsed = parseSignVaultQuery(input.question);
    if (!parsed.foldedPhrase) {
      return { items: [] };
    }

    const rawSearchTokens = (
      parsed.entityFoldedTokens.length > 0 ? parsed.entityFoldedTokens : parsed.foldedTokens
    )
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter((t) => t.length >= 2)
      .slice(0, 8);

    const pageHitIds: string[] = [];
    const primaryPageHitEnvelopeIds = new Set<string>();
    const fallbackPageHitEnvelopeIds = new Set<string>();

    if (rawSearchTokens.length > 0) {
      const ftsQuery = rawSearchTokens.join(' ');
      const { rows: primaryHits } = await sql<{ page_id: string; envelope_id: string }>`
        SELECT page_id, envelope_id
        FROM ludy_sign.search_vault_page_ids(
          ${ftsQuery}::text,
          ${input.status ?? null}::text,
          ${VAULT_FTS_PAGE_LIMIT}::integer
        )
      `.execute(ctx.trx);
      for (const hit of primaryHits) {
        pageHitIds.push(hit.page_id);
        primaryPageHitEnvelopeIds.add(hit.envelope_id);
      }

      if (primaryPageHitEnvelopeIds.size === 0 && rawSearchTokens.length >= 2) {
        const topTokens = [...rawSearchTokens].sort((a, b) => b.length - a.length).slice(0, 3);
        const fallbackGroups = await Promise.all(
          topTokens.map((tok) =>
            sql<{ page_id: string; envelope_id: string }>`
              SELECT page_id, envelope_id
              FROM ludy_sign.search_vault_page_ids(
                ${tok}::text,
                ${input.status ?? null}::text,
                40::integer
              )
            `.execute(ctx.trx),
          ),
        );
        for (const group of fallbackGroups) {
          for (const hit of group.rows) {
            pageHitIds.push(hit.page_id);
            fallbackPageHitEnvelopeIds.add(hit.envelope_id);
          }
        }
      }
    }

    let q = ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'subject',
        'status',
        'source_kind',
        'source_id',
        'source_sha256',
        'page_count',
        'shared_summary_json',
        'completed_at',
        'updated_at',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.status !== undefined) {
      q = q.where('status', '=', input.status);
    } else {
      q = q.where('status', '!=', 'voided');
    }

    q = applyVaultAccessibilitySql(q, ctx, currentUserId);

    const primaryMatchedIds = [...primaryPageHitEnvelopeIds];
    const allPageMatchedIds = [...new Set([...primaryPageHitEnvelopeIds, ...fallbackPageHitEnvelopeIds])];

    if (rawSearchTokens.length > 0) {
      const orTsQueryStr = rawSearchTokens.map((t) => `${t}:*`).join(' | ');
      q = q.where((eb) => {
        const clauses = [
          sql<boolean>`ludy_kernel.search_vector(title || ' ' || COALESCE(subject, '')) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})`,
          sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_sign.envelope_obligation o
            WHERE o.org_id = ludy_sign.envelope.org_id
              AND o.envelope_id = ludy_sign.envelope.id
              AND o.status = 'confirmed'
              AND (
                ludy_kernel.search_vector(
                  COALESCE(o.counterparty_name, '') || ' ' ||
                  COALESCE(o.counterparty_tax_code, '') || ' ' ||
                  CASE WHEN o.counterparty_tax_code IS NOT NULL AND pg_catalog.length(o.counterparty_tax_code) = 13
                    THEN pg_catalog.substring(o.counterparty_tax_code, 1, 10) || ' ' || pg_catalog.substring(o.counterparty_tax_code, 11, 3)
                    ELSE ''
                  END
                ) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})
                OR ludy_kernel.search_vector(
                  COALESCE(o.contract_value::text, '') || ' ' ||
                  COALESCE(o.currency, '') || ' ' ||
                  COALESCE(o.effective_date::text, '') || ' ' ||
                  COALESCE(o.expiry_date::text, '') || ' ' ||
                  COALESCE(o.renewal_notice_days::text, '') || ' ' ||
                  COALESCE(o.obligations_json::text, '')
                ) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})
              )
          )`,
          sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_sign.ai_analysis a
            WHERE a.org_id = ludy_sign.envelope.org_id
              AND a.envelope_id = ludy_sign.envelope.id
              AND a.status = 'completed'
              AND ludy_kernel.search_vector(COALESCE(a.summary_text, '') || ' ' || COALESCE(a.risk_clauses_json::text, '')) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})
          )`,
          sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_sign.playbook_check pc
            WHERE pc.org_id = ludy_sign.envelope.org_id
              AND pc.envelope_id = ludy_sign.envelope.id
              AND ludy_kernel.search_vector(COALESCE(pc.findings_json::text, '')) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})
          )`,
          sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_sign.kyc_check kc
            JOIN ludy_sign.field f
              ON f.org_id = kc.org_id
             AND f.id = kc.field_id
             AND f.attachment_file_id = kc.file_id
            WHERE kc.org_id = ludy_sign.envelope.org_id
              AND kc.envelope_id = ludy_sign.envelope.id
              AND ludy_sign.can_read_sign_file(kc.file_id)
              AND ludy_kernel.search_vector(COALESCE(kc.findings_json::text, '')) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr})
          )`,
          sql<boolean>`(shared_summary_json IS NOT NULL AND ludy_kernel.search_vector(shared_summary_json::text) @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${orTsQueryStr}))`,
        ];
        if (parsed.entityFoldedTokens.length === 0) {
          if (parsed.hasRenewalIntent) {
            clauses.push(
              sql<boolean>`EXISTS (
                SELECT 1 FROM ludy_sign.envelope_obligation o
                WHERE o.org_id = ludy_sign.envelope.org_id
                  AND o.envelope_id = ludy_sign.envelope.id
                  AND o.status = 'confirmed'
                  AND (o.expiry_date IS NOT NULL OR o.renewal_notice_days IS NOT NULL OR o.auto_renew = true)
              )`,
            );
          }
          if (parsed.hasValueIntent) {
            clauses.push(
              sql<boolean>`EXISTS (
                SELECT 1 FROM ludy_sign.envelope_obligation o
                WHERE o.org_id = ludy_sign.envelope.org_id
                  AND o.envelope_id = ludy_sign.envelope.id
                  AND o.status = 'confirmed'
                  AND o.contract_value IS NOT NULL
              )`,
            );
          }
          if (parsed.hasObligationIntent) {
            clauses.push(
              sql<boolean>`EXISTS (
                SELECT 1 FROM ludy_sign.envelope_obligation o
                WHERE o.org_id = ludy_sign.envelope.org_id
                  AND o.envelope_id = ludy_sign.envelope.id
                  AND o.status = 'confirmed'
                  AND o.obligations_json IS NOT NULL
                  AND pg_catalog.jsonb_typeof(o.obligations_json) = 'array'
                  AND pg_catalog.jsonb_array_length(o.obligations_json) > 0
              )`,
            );
          }
        }
        return allPageMatchedIds.length > 0
          ? eb.or([eb('id', 'in', allPageMatchedIds), ...clauses])
          : eb.or(clauses);
      });
    } else if (parsed.hasRenewalIntent || parsed.hasValueIntent || parsed.hasObligationIntent) {
      q = q.where((eb) => {
        const clauses = [];
        if (parsed.hasRenewalIntent) {
          clauses.push(
            sql<boolean>`EXISTS (
              SELECT 1 FROM ludy_sign.envelope_obligation o
              WHERE o.org_id = ludy_sign.envelope.org_id
                AND o.envelope_id = ludy_sign.envelope.id
                AND o.status = 'confirmed'
                AND (o.expiry_date IS NOT NULL OR o.renewal_notice_days IS NOT NULL OR o.auto_renew = true)
            )`,
          );
        }
        if (parsed.hasValueIntent) {
          clauses.push(
            sql<boolean>`EXISTS (
              SELECT 1 FROM ludy_sign.envelope_obligation o
              WHERE o.org_id = ludy_sign.envelope.org_id
                AND o.envelope_id = ludy_sign.envelope.id
                AND o.status = 'confirmed'
                AND o.contract_value IS NOT NULL
            )`,
          );
        }
        if (parsed.hasObligationIntent) {
          clauses.push(
            sql<boolean>`EXISTS (
              SELECT 1 FROM ludy_sign.envelope_obligation o
              WHERE o.org_id = ludy_sign.envelope.org_id
                AND o.envelope_id = ludy_sign.envelope.id
                AND o.status = 'confirmed'
                AND o.obligations_json IS NOT NULL
                AND pg_catalog.jsonb_typeof(o.obligations_json) = 'array'
                AND pg_catalog.jsonb_array_length(o.obligations_json) > 0
            )`,
          );
        }
        return eb.or(clauses);
      });
    }

    let orderedQuery = q;
    if (primaryMatchedIds.length > 0) {
      orderedQuery = orderedQuery.orderBy(
        sql`CASE WHEN id IN (${sql.join(primaryMatchedIds)}) THEN 0 ELSE 1 END`,
        'asc',
      );
    } else if (allPageMatchedIds.length > 0) {
      orderedQuery = orderedQuery.orderBy(
        sql`CASE WHEN id IN (${sql.join(allPageMatchedIds)}) THEN 0 ELSE 1 END`,
        'asc',
      );
    }

    const envRows = await orderedQuery
      .orderBy(sql`completed_at DESC NULLS LAST`)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .limit(VAULT_FTS_ENVELOPE_LIMIT)
      .execute();

    if (envRows.length === 0) {
      return { items: [] };
    }

    const accessibleEnvRows = envRows.filter((row) => isEnvelopeRowAccessibleJs(ctx, currentUserId, row));
    if (accessibleEnvRows.length === 0) {
      return { items: [] };
    }

    const accessibleIds = accessibleEnvRows.map((r) => r.id);
    const uniquePageHitIds = [...new Set(pageHitIds)].slice(0, VAULT_FTS_PAGE_LIMIT * 3);
    const extraOrTsQueryStr = rawSearchTokens.length > 0 ? rawSearchTokens.map((t) => `${t}:*`).join(' | ') : null;

    const [
      obligationRows,
      analysisRows,
      primaryDocByEnvelope,
      docPageCountRows,
      matchedPageRows,
      extraPageRows,
      playbookRows,
      kycRows,
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_obligation')
        .select([
          'envelope_id',
          'counterparty_name',
          'counterparty_tax_code',
          'effective_date',
          'expiry_date',
          'renewal_notice_days',
          'auto_renew',
          'contract_value',
          'currency',
          'obligations_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .where('status', '=', 'confirmed')
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.ai_analysis')
        .select(['envelope_id', 'source_sha256', 'summary_text', 'risk_clauses_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .where('status', '=', 'completed')
        .orderBy(sql`completed_at DESC NULLS LAST`)
        .orderBy('created_at', 'desc')
        .execute(),
      resolvePrimaryEnvelopeDocMap(ctx.trx, ctx.orgId, accessibleIds),
      ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['envelope_id', 'page_count'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .execute(),
      uniquePageHitIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_sign.envelope_page_text')
            .select(['id', 'envelope_id', 'doc_index', 'page_number', 'global_page_number', 'page_text'])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', 'in', accessibleIds)
            .where('id', 'in', uniquePageHitIds)
            .orderBy('doc_index', 'asc')
            .orderBy('page_number', 'asc')
            .execute()
        : Promise.resolve([]),
      extraOrTsQueryStr
        ? ctx.trx
            .selectFrom('ludy_sign.envelope_page_text')
            .select(['id', 'envelope_id', 'doc_index', 'page_number', 'global_page_number', 'page_text'])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', 'in', accessibleIds)
            .where(
              sql<boolean>`search @@ pg_catalog.to_tsquery('pg_catalog.simple'::pg_catalog.regconfig, ${extraOrTsQueryStr})`,
            )
            .orderBy('doc_index', 'asc')
            .orderBy('page_number', 'asc')
            .limit(VAULT_FTS_PAGE_LIMIT)
            .execute()
        : Promise.resolve([]),
      ctx.trx
        .selectFrom('ludy_sign.playbook_check')
        .select(['envelope_id', 'source_sha256', 'findings_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.kyc_check as kc')
        .innerJoin('ludy_sign.field as f', (join) =>
          join
            .onRef('f.org_id', '=', 'kc.org_id')
            .onRef('f.id', '=', 'kc.field_id')
            .onRef('f.attachment_file_id', '=', 'kc.file_id'),
        )
        .select(['kc.envelope_id', 'kc.status', 'kc.findings_json'])
        .where('kc.org_id', '=', ctx.orgId)
        .where('kc.envelope_id', 'in', accessibleIds)
        .where(sql<boolean>`ludy_sign.can_read_sign_file(kc.file_id)`)
        .execute(),
    ]);

    const packetPageCountByEnvelope = new Map<string, number>();
    for (const row of docPageCountRows) {
      if (typeof row.page_count === 'number' && row.page_count > 0) {
        packetPageCountByEnvelope.set(
          row.envelope_id,
          (packetPageCountByEnvelope.get(row.envelope_id) ?? 0) + row.page_count,
        );
      }
    }

    const obligationByEnvelope = new Map<string, (typeof obligationRows)[number]>();
    for (const obl of obligationRows) {
      if (!obligationByEnvelope.has(obl.envelope_id)) {
        obligationByEnvelope.set(obl.envelope_id, obl);
      }
    }

    const analysisByKey = new Map<string, { summaryText: string | null; riskClausesJson: unknown }>();
    for (const a of analysisRows) {
      const key = `${a.envelope_id}:${a.source_sha256}`;
      if (!analysisByKey.has(key)) {
        analysisByKey.set(key, {
          summaryText: a.summary_text,
          riskClausesJson: a.risk_clauses_json,
        });
      }
    }

    const pagesByEnvelope = new Map<string, SignVaultPageTextInput[]>();
    const seenPageIds = new Set<string>();
    for (const pt of [...matchedPageRows, ...extraPageRows]) {
      if (seenPageIds.has(pt.id)) continue;
      seenPageIds.add(pt.id);
      const list = pagesByEnvelope.get(pt.envelope_id) ?? [];
      list.push({
        docIndex: Number(pt.doc_index),
        pageNumber: pt.page_number,
        globalPageNumber: pt.global_page_number,
        pageText: pt.page_text,
      });
      pagesByEnvelope.set(pt.envelope_id, list);
    }

    const currentShaByEnvelope = new Map<string, string>();
    for (const env of accessibleEnvRows) {
      const primary = primaryDocByEnvelope.get(env.id);
      currentShaByEnvelope.set(env.id, primary?.sourceSha256 ?? env.source_sha256);
    }
    const freshPlaybookFindings = await loadFreshPlaybookFindingsByEnvelope(
      ctx.trx,
      ctx.orgId,
      playbookRows.map((pc) => ({
        envelope_id: pc.envelope_id,
        source_sha256: pc.source_sha256,
        findings_json: pc.findings_json,
        current_sha256: currentShaByEnvelope.get(pc.envelope_id) ?? '',
      })),
    );
    const playbookByKey = new Map<string, SignVaultPlaybookFindingInput[]>();
    for (const [envId, findings] of freshPlaybookFindings) {
      const sha = currentShaByEnvelope.get(envId) ?? '';
      playbookByKey.set(
        `${envId}:${sha}`,
        findings
          .filter((f) => f.verdict !== 'pass' || Boolean(f.quoteExcerpt) || Boolean(f.manualNote))
          .map((f) => ({
            ruleTitle: f.ruleTitle,
            severity: f.severity,
            verdict: f.verdict,
            rationale: f.rationale,
            pageNumber: f.pageNumber,
            quoteExcerpt: f.quoteExcerpt,
            manualNote: f.manualNote,
          })),
      );
    }

    const kycByEnvelope = new Map<string, SignVaultKycFindingInput[]>();
    for (const kc of kycRows) {
      const parsedKyc = parseKycFindingsForVault(kc.status, kc.findings_json);
      if (!parsedKyc) continue;
      const list = kycByEnvelope.get(kc.envelope_id) ?? [];
      list.push(parsedKyc);
      kycByEnvelope.set(kc.envelope_id, list);
    }

    const candidates: SignVaultCandidateInput[] = accessibleEnvRows.map((env) => {
      const obl = obligationByEnvelope.get(env.id) ?? null;
      const primary = primaryDocByEnvelope.get(env.id);
      const effectiveSourceSha256 = primary?.sourceSha256 ?? env.source_sha256;
      const packetPageCount = packetPageCountByEnvelope.get(env.id) ?? primary?.pageCount ?? env.page_count;
      const analysis = analysisByKey.get(`${env.id}:${effectiveSourceSha256}`) ?? null;
      return {
        envelopeId: env.id,
        title: env.title,
        subject: env.subject,
        status: env.status,
        sourceKind: env.source_kind,
        pageCount: packetPageCount,
        completedAt: isoOrNull(env.completed_at),
        updatedAt: new Date(env.updated_at).toISOString(),
        sharedSummaryJson: env.shared_summary_json,
        obligation: obl
          ? {
              counterpartyName: obl.counterparty_name,
              counterpartyTaxCode: obl.counterparty_tax_code,
              effectiveDate: dateOrNull(obl.effective_date),
              expiryDate: dateOrNull(obl.expiry_date),
              renewalNoticeDays: obl.renewal_notice_days,
              autoRenew: Boolean(obl.auto_renew),
              contractValue: obl.contract_value,
              currency: obl.currency,
              obligationsJson: obl.obligations_json,
            }
          : null,
        analysis,
        pageTexts: pagesByEnvelope.get(env.id),
        playbookFindings: playbookByKey.get(`${env.id}:${effectiveSourceSha256}`),
        kycFindings: kycByEnvelope.get(env.id),
      };
    });

    return {
      items: scoreSignVaultCandidates(candidates, input.question, input.limit),
    };
  },
});

export interface PortfolioAggregationInputs {
  asOfDate: string;
  statusRows: ReadonlyArray<{ status: string; count: string | number }>;
  obligationValueRows: ReadonlyArray<{
    status: string;
    currency: string;
    sumValue: string | null;
    contractCount: string | number;
  }>;
  expiryRows: ReadonlyArray<{
    bucket: 'overdue' | 'within30' | 'within60' | 'within90';
    currency: string | null;
    sumValue: string | null;
    contractCount: string | number;
    valuedCount: string | number;
  }>;
  playbookRisks: {
    openRiskEnvelopes: number;
    failFindings: number;
    warnFindings: number;
  };
  kycStatusRows: ReadonlyArray<{ status: string; count: string | number }>;
}

const CURRENCY_ORDER = new Map<string, number>([
  ['VND', 0],
  ['USD', 1],
]);

function compareCurrency(a: string, b: string): number {
  const rankA = CURRENCY_ORDER.get(a) ?? 99;
  const rankB = CURRENCY_ORDER.get(b) ?? 99;
  if (rankA !== rankB) return rankA - rankB;
  return a < b ? -1 : a > b ? 1 : 0;
}

function addMoneyStr(left: string, right: string | null | undefined): string {
  if (!right) return left;
  try {
    return toMoney(money(left).plus(money(right)));
  } catch {
    return left;
  }
}

export function buildVaultPortfolioSummary(data: PortfolioAggregationInputs): SignVaultPortfolioSummaryResult {
  let activeCount = 0;
  let completedCount = 0;
  let draftCount = 0;
  let closedCount = 0;

  for (const row of data.statusRows) {
    const n = Number(row.count) || 0;
    if (row.status === 'sent' || row.status === 'in_progress') activeCount += n;
    else if (row.status === 'completed') completedCount += n;
    else if (row.status === 'draft') draftCount += n;
    else if (row.status === 'declined' || row.status === 'expired') closedCount += n;
  }

  const totalEnvelopes = activeCount + completedCount + draftCount + closedCount;

  const currencyMap = new Map<
    string,
    {
      totalValue: string;
      activeValue: string;
      completedValue: string;
      totalCount: number;
      activeCount: number;
      completedCount: number;
    }
  >();

  for (const row of data.obligationValueRows) {
    const currency = row.currency || 'VND';
    const count = Number(row.contractCount) || 0;
    if (count === 0 && !row.sumValue) continue;
    const entry = currencyMap.get(currency) ?? {
      totalValue: '0',
      activeValue: '0',
      completedValue: '0',
      totalCount: 0,
      activeCount: 0,
      completedCount: 0,
    };
    entry.totalValue = addMoneyStr(entry.totalValue, row.sumValue);
    entry.totalCount += count;
    if (row.status === 'sent' || row.status === 'in_progress') {
      entry.activeValue = addMoneyStr(entry.activeValue, row.sumValue);
      entry.activeCount += count;
    } else if (row.status === 'completed') {
      entry.completedValue = addMoneyStr(entry.completedValue, row.sumValue);
      entry.completedCount += count;
    }
    currencyMap.set(currency, entry);
  }

  const currencyTotals: SignVaultPortfolioCurrencySummary[] = [...currencyMap.entries()]
    .sort(([a], [b]) => compareCurrency(a, b))
    .map(([currency, v]) => ({
      currency,
      totalValue: toMoney(money(v.totalValue)),
      activeValue: toMoney(money(v.activeValue)),
      completedValue: toMoney(money(v.completedValue)),
      totalCount: v.totalCount,
      activeCount: v.activeCount,
      completedCount: v.completedCount,
    }));

  const makeEmptyBucket = () => ({
    count: 0,
    byCurrency: new Map<string, { amount: string; contractCount: number }>(),
  });
  const overdueAcc = makeEmptyBucket();
  const d30Acc = makeEmptyBucket();
  const d60Acc = makeEmptyBucket();
  const d90Acc = makeEmptyBucket();

  const addToBucket = (
    acc: ReturnType<typeof makeEmptyBucket>,
    row: PortfolioAggregationInputs['expiryRows'][number],
  ) => {
    acc.count += Number(row.contractCount) || 0;
    const valued = Number(row.valuedCount) || 0;
    if (row.currency && (valued > 0 || row.sumValue)) {
      const prev = acc.byCurrency.get(row.currency) ?? { amount: '0', contractCount: 0 };
      prev.amount = addMoneyStr(prev.amount, row.sumValue);
      prev.contractCount += valued;
      acc.byCurrency.set(row.currency, prev);
    }
  };

  for (const row of data.expiryRows) {
    if (row.bucket === 'overdue') {
      addToBucket(overdueAcc, row);
    } else if (row.bucket === 'within30') {
      addToBucket(d30Acc, row);
      addToBucket(d60Acc, row);
      addToBucket(d90Acc, row);
    } else if (row.bucket === 'within60') {
      addToBucket(d60Acc, row);
      addToBucket(d90Acc, row);
    } else if (row.bucket === 'within90') {
      addToBucket(d90Acc, row);
    }
  }

  const finalizeBucket = (acc: ReturnType<typeof makeEmptyBucket>): SignVaultExpiryBucket => {
    const valuesByCurrency: SignVaultCurrencyAmount[] = [...acc.byCurrency.entries()]
      .sort(([a], [b]) => compareCurrency(a, b))
      .map(([currency, v]) => ({
        currency,
        amount: toMoney(money(v.amount)),
        contractCount: v.contractCount,
      }));
    return { count: acc.count, valuesByCurrency };
  };

  let kycPendingCount = 0;
  let kycMismatchCount = 0;
  let kycNeedsReviewCount = 0;
  for (const row of data.kycStatusRows) {
    const n = Number(row.count) || 0;
    if (row.status === 'pending') kycPendingCount += n;
    else if (row.status === 'mismatch') kycMismatchCount += n;
    else if (row.status === 'needs_review') kycNeedsReviewCount += n;
  }

  return {
    asOfDate: data.asOfDate,
    totalEnvelopes,
    statusCounts: {
      activeCount,
      completedCount,
      draftCount,
      closedCount,
    },
    currencyTotals,
    expiring: {
      overdueExpired: finalizeBucket(overdueAcc),
      within30Days: finalizeBucket(d30Acc),
      within60Days: finalizeBucket(d60Acc),
      within90Days: finalizeBucket(d90Acc),
    },
    risks: {
      playbookOpenRiskEnvelopes: data.playbookRisks.openRiskEnvelopes,
      playbookFailFindings: data.playbookRisks.failFindings,
      playbookWarnFindings: data.playbookRisks.warnFindings,
      kycPendingCount,
      kycMismatchCount,
      kycNeedsReviewCount,
    },
  };
}

export const vaultPortfolioSummary = defineQuery({
  name: 'sign.vault.portfolio_summary',
  input: zSignVaultPortfolioSummaryInput,
  access: READERS,
  handler: async (ctx): Promise<SignVaultPortfolioSummaryResult> => {
    const currentUserId = assertUser(ctx);
    await assertSignAppOn(ctx);

    const todayVn = vietnamToday(new Date());
    const d30 = addDaysIso(todayVn, 30);
    const d60 = addDaysIso(todayVn, 60);
    const d90 = addDaysIso(todayVn, 90);

    const baseAccessibleQuery = () => {
      let q = ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['org_id', 'id', 'status', 'source_sha256'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '!=', 'voided');
      q = applyVaultAccessibilitySql(q, ctx, currentUserId);
      return q;
    };

    const activeRuleSpecs = await listActivePlaybookRuleSpecsOnTrx(ctx.trx, ctx.orgId);
    const expectedRuleCount = activeRuleSpecs.length;
    const expectedRulesJson = JSON.stringify(
      activeRuleSpecs.map((r) => ({
        rule_id: r.ruleId,
        revision: r.revision,
        title: r.title,
        severity: r.severity,
      })),
    );

    const [statusRes, obligationValueRes, expiryRes, playbookRiskRes, kycRes] = await Promise.all([
      ctx.trx
        .with('accessible_env', baseAccessibleQuery)
        .selectFrom('accessible_env')
        .select(['status', sql<string>`pg_catalog.count(*)::text`.as('count')])
        .groupBy('status')
        .execute(),
      ctx.trx
        .with('accessible_env', baseAccessibleQuery)
        .selectFrom('accessible_env as a')
        .innerJoin('ludy_sign.envelope_obligation as o', (join) =>
          join.onRef('o.org_id', '=', 'a.org_id').onRef('o.envelope_id', '=', 'a.id'),
        )
        .select([
          'a.status',
          'o.currency',
          sql<string | null>`pg_catalog.sum(o.contract_value)::text`.as('sum_value'),
          sql<string>`pg_catalog.count(*)::text`.as('contract_count'),
        ])
        .where('o.status', '=', 'confirmed')
        .where('o.superseded_by_envelope_id', 'is', null)
        .where('o.contract_value', 'is not', null)
        .groupBy(['a.status', 'o.currency'])
        .execute(),
      ctx.trx
        .with('accessible_env', baseAccessibleQuery)
        .selectFrom('accessible_env as a')
        .innerJoin('ludy_sign.envelope_obligation as o', (join) =>
          join.onRef('o.org_id', '=', 'a.org_id').onRef('o.envelope_id', '=', 'a.id'),
        )
        .select([
          sql<'overdue' | 'within30' | 'within60' | 'within90'>`CASE
            WHEN o.expiry_date < ${todayVn}::date THEN 'overdue'
            WHEN o.expiry_date <= ${d30}::date THEN 'within30'
            WHEN o.expiry_date <= ${d60}::date THEN 'within60'
            ELSE 'within90'
          END`.as('bucket'),
          'o.currency',
          sql<string | null>`pg_catalog.sum(o.contract_value)::text`.as('sum_value'),
          sql<string>`pg_catalog.count(*)::text`.as('contract_count'),
          sql<string>`pg_catalog.count(o.contract_value)::text`.as('valued_count'),
        ])
        .where('a.status', '=', 'completed')
        .where('o.status', '=', 'confirmed')
        .where('o.superseded_by_envelope_id', 'is', null)
        .where('o.expiry_date', 'is not', null)
        .where(sql<boolean>`o.expiry_date <= ${d90}::date`)
        .groupBy([
          sql`1`,
          'o.currency',
        ])
        .execute(),
      expectedRuleCount === 0
        ? Promise.resolve({
            rows: [] as Array<{ envelope_id: string; fail_count: string; warn_count: string }>,
          })
        : sql<{ envelope_id: string; fail_count: string; warn_count: string }>`
            WITH accessible_env AS (${baseAccessibleQuery()}),
            expected_rules AS (
              SELECT er.rule_id, er.revision, er.title, er.severity
              FROM pg_catalog.jsonb_to_recordset(${expectedRulesJson}::jsonb)
                AS er(rule_id text, revision text, title text, severity text)
            )
            SELECT
              pc.envelope_id,
              agg.fail_count::text AS fail_count,
              agg.warn_count::text AS warn_count
            FROM accessible_env AS a
            INNER JOIN ludy_sign.playbook_check AS pc
              ON pc.org_id = a.org_id
             AND pc.envelope_id = a.id
            LEFT JOIN ludy_sign.envelope_document AS ed
              ON ed.org_id = a.org_id
             AND ed.envelope_id = a.id
             AND ed.doc_index = 1
            CROSS JOIN LATERAL (
              SELECT
                pg_catalog.count(*) FILTER (
                  WHERE v.is_valid
                ) AS valid_count,
                pg_catalog.count(DISTINCT v.rule_id) FILTER (
                  WHERE v.is_valid
                ) AS distinct_rule_count,
                pg_catalog.count(DISTINCT er.rule_id) FILTER (
                  WHERE v.is_valid
                    AND er.rule_id IS NOT NULL
                    AND (
                      (v.rule_revision IS NOT NULL AND v.rule_revision = er.revision)
                      OR (
                        v.rule_revision IS NULL
                        AND v.rule_title = er.title
                        AND v.severity = er.severity
                      )
                    )
                ) AS matched_rule_count,
                pg_catalog.count(*) FILTER (
                  WHERE v.is_valid AND v.verdict = 'fail'
                ) AS fail_count,
                pg_catalog.count(*) FILTER (
                  WHERE v.is_valid AND v.verdict = 'warn'
                ) AS warn_count
              FROM pg_catalog.jsonb_array_elements(
                CASE
                  WHEN pg_catalog.jsonb_typeof(pc.findings_json) = 'array' THEN pc.findings_json
                  ELSE '[]'::jsonb
                END
              ) AS elem
              CROSS JOIN LATERAL (
                SELECT
                  pg_catalog.jsonb_typeof(elem) = 'object'
                    AND COALESCE(elem->>'ruleId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    AND pg_catalog.length(pg_catalog.btrim(COALESCE(elem->>'ruleTitle', ''))) > 0
                    AND pg_catalog.length(pg_catalog.btrim(COALESCE(elem->>'rationale', ''))) > 0 AS is_valid,
                  elem->>'ruleId' AS rule_id,
                  pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(elem->>'ruleTitle', ''), '\\s+', ' ', 'g')) AS rule_title,
                  CASE
                    WHEN elem->>'severity' IN ('info', 'warn', 'critical') THEN elem->>'severity'
                    ELSE 'warn'
                  END AS severity,
                  CASE
                    WHEN elem->>'verdict' IN ('pass', 'warn', 'fail', 'unknown') THEN elem->>'verdict'
                    ELSE 'unknown'
                  END AS verdict,
                  CASE
                    WHEN COALESCE(elem->>'ruleRevision', '') ~ '^[0-9a-f]{64}$' THEN elem->>'ruleRevision'
                    ELSE NULL
                  END AS rule_revision
              ) AS v
              LEFT JOIN expected_rules AS er
                ON er.rule_id = v.rule_id
            ) AS agg
            WHERE pc.source_sha256 = COALESCE(ed.source_sha256, a.source_sha256)
              AND agg.valid_count = ${expectedRuleCount}
              AND agg.distinct_rule_count = ${expectedRuleCount}
              AND agg.matched_rule_count = ${expectedRuleCount}
              AND (agg.fail_count > 0 OR agg.warn_count > 0)
          `.execute(ctx.trx),
      ctx.trx
        .with('accessible_env', baseAccessibleQuery)
        .selectFrom('accessible_env as a')
        .innerJoin('ludy_sign.kyc_check as kc', (join) =>
          join.onRef('kc.org_id', '=', 'a.org_id').onRef('kc.envelope_id', '=', 'a.id'),
        )
        .innerJoin('ludy_sign.field as f', (join) =>
          join
            .onRef('f.org_id', '=', 'kc.org_id')
            .onRef('f.id', '=', 'kc.field_id')
            .onRef('f.attachment_file_id', '=', 'kc.file_id'),
        )
        .select(['kc.status', sql<string>`pg_catalog.count(*)::text`.as('count')])
        .where(sql<boolean>`ludy_sign.can_read_sign_file(kc.file_id)`)
        .groupBy('kc.status')
        .execute(),
    ]);

    let openRiskEnvelopes = 0;
    let failFindings = 0;
    let warnFindings = 0;
    for (const row of playbookRiskRes.rows) {
      const fails = Number(row.fail_count);
      const warns = Number(row.warn_count);
      if (fails > 0 || warns > 0) {
        openRiskEnvelopes += 1;
        failFindings += fails;
        warnFindings += warns;
      }
    }

    return buildVaultPortfolioSummary({
      asOfDate: todayVn,
      statusRows: statusRes,
      obligationValueRows: obligationValueRes.map((r) => ({
        status: r.status,
        currency: r.currency,
        sumValue: r.sum_value,
        contractCount: r.contract_count,
      })),
      expiryRows: expiryRes.map((r) => ({
        bucket: r.bucket,
        currency: r.currency,
        sumValue: r.sum_value,
        contractCount: r.contract_count,
        valuedCount: r.valued_count,
      })),
      playbookRisks: {
        openRiskEnvelopes,
        failFindings,
        warnFindings,
      },
      kycStatusRows: kycRes,
    });
  },
});

export const signVaultQueries: SignQueryList = [vaultSearch, vaultPortfolioSummary];
