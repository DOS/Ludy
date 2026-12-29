// SPDX-License-Identifier: AGPL-3.0-only
// Unified AI coworker @mention parser and deterministic R2/R3 action intent classifier for Ludy Chat (#13387, Refs #13378).
// Recognizes explicit @<name> mentions for all 4 org-chart coworkers (gm/Vy, finance/Ly, marketing/Uy, sales/Dy)
// using both default COWORKER_ROSTER names and any org-customized display names from ludy_kernel.agent.
// Ignores email addresses, fenced and inline code blocks, and identifier substrings.
import {
  COWORKER_ROSTER,
  MESSENGER_COWORKER_KEYS,
  type MessengerCoworkerKey,
} from '@ludy/kernel-contract';

export type CoworkerCustomNames = Partial<Record<MessengerCoworkerKey, string | null | undefined>>;

export const MESSENGER_COWORKER_ROLE_TITLES: Readonly<Record<MessengerCoworkerKey, string>> = {
  gm: 'Trợ lý điều hành',
  finance: 'Kế toán & Nhân sự',
  marketing: 'Tiếp thị & Quảng cáo',
  sales: 'Bán hàng & CSKH',
};

const EMAIL_OR_IDENT_BEFORE_RE = /[\p{L}\p{N}._%+-]/u;
const IDENT_AFTER_RE = /[\p{L}\p{N}_]/u;
const DOMAIN_CHAR_RE = /[\p{L}\p{N}]/u;

interface ScanCandidate {
  readonly kind: 'human' | 'coworker';
  readonly key: MessengerCoworkerKey | null;
  readonly normalized: string;
}

function normalizeAlias(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Strip fenced code blocks (```...``` / ~~~...~~~) and inline code spans (`...`) using a single-pass linear scanner
 * so @mentions inside code snippets are never triggered and input cannot cause regex backtracking.
 */
export function stripMarkdownCode(body: string): string {
  const len = body.length;
  const out: string[] = [];
  let i = 0;

  while (i < len) {
    // Check fenced code block at start of string or start of line (allowing up to 3 leading spaces).
    const atLineStart = i === 0 || body[i - 1] === '\n';
    if (atLineStart) {
      let lead = i;
      while (lead < len && lead - i < 3 && body[lead] === ' ') lead += 1;
      const ch = body[lead];
      if (ch === '`' || ch === '~') {
        let fenceLen = 0;
        while (lead + fenceLen < len && body[lead + fenceLen] === ch) fenceLen += 1;
        if (fenceLen >= 3) {
          // Advance past opening fence line.
          let cursor = lead + fenceLen;
          while (cursor < len && body[cursor] !== '\n') cursor += 1;
          if (cursor < len) cursor += 1;
          // Scan lines until matching closing fence or EOF.
          while (cursor < len) {
            let closeLead = cursor;
            while (closeLead < len && closeLead - cursor < 3 && body[closeLead] === ' ') closeLead += 1;
            let closeLen = 0;
            while (closeLead + closeLen < len && body[closeLead + closeLen] === ch) closeLen += 1;
            let lineEnd = closeLead + closeLen;
            while (lineEnd < len && body[lineEnd] !== '\n') lineEnd += 1;
            const trailingOnlySpace =
              closeLen >= fenceLen &&
              body.slice(closeLead + closeLen, lineEnd).trim().length === 0;
            cursor = lineEnd < len ? lineEnd + 1 : len;
            if (trailingOnlySpace) break;
          }
          out.push(body.slice(i, cursor).replace(/[^\n]/g, ' '));
          i = cursor;
          continue;
        }
      }
    }

    // Inline code span starting with one or more backticks.
    if (body[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < len && body[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let closePos = body.indexOf(needle, i + tickLen);
      // Ensure closing delimiter has exact tick length (not a longer run).
      while (closePos !== -1) {
        const beforeIsTick = closePos > 0 && body[closePos - 1] === '`';
        const afterIsTick = closePos + tickLen < len && body[closePos + tickLen] === '`';
        if (!beforeIsTick && !afterIsTick) break;
        closePos = body.indexOf(needle, closePos + tickLen);
      }
      if (closePos !== -1) {
        const spanEnd = closePos + tickLen;
        out.push(body.slice(i, spanEnd).replace(/[^\n]/g, ' '));
        i = spanEnd;
        continue;
      }
      // Unclosed backtick run: emit literally.
      out.push(needle);
      i += tickLen;
      continue;
    }

    out.push(body[i]!);
    i += 1;
  }

  return out.join('');
}

function buildScanCandidates(
  keys: readonly MessengerCoworkerKey[],
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): ScanCandidate[] {
  const candidates: ScanCandidate[] = [];
  const seenNormalized = new Set<string>();

  // 1. Validated human teammate mentions take precedence on exact alias collisions AND
  //    participate in longest-first matching so multi-word human names like "@Ly Nguyễn"
  //    consume the full span before shorter coworker aliases like "ly" can match.
  if (excludeNames) {
    for (const rawHuman of excludeNames) {
      const normalized = normalizeAlias(rawHuman);
      if (normalized.length > 0 && !seenNormalized.has(normalized)) {
        seenNormalized.add(normalized);
        candidates.push({ kind: 'human', key: null, normalized });
      }
    }
  }

  // 2. Custom org names take precedence on collision over default roster names.
  for (const key of keys) {
    const custom = customNames?.[key];
    if (typeof custom === 'string') {
      const normalized = normalizeAlias(custom);
      if (normalized.length > 0 && !seenNormalized.has(normalized)) {
        seenNormalized.add(normalized);
        candidates.push({ kind: 'coworker', key, normalized });
      }
    }
  }

  for (const key of keys) {
    const fallback = COWORKER_ROSTER[key];
    const normalized = normalizeAlias(fallback);
    if (normalized.length > 0 && !seenNormalized.has(normalized)) {
      seenNormalized.add(normalized);
      candidates.push({ kind: 'coworker', key, normalized });
    }
  }

  // Longest normalized candidate first so multi-word human/custom names match before shorter prefixes.
  candidates.sort((a, b) => b.normalized.length - a.normalized.length);
  return candidates;
}

function matchNormalizedAliasAt(lower: string, start: number, normalized: string): number {
  let srcIdx = start;
  let patIdx = 0;
  while (patIdx < normalized.length) {
    const pCh = normalized[patIdx]!;
    if (pCh === ' ') {
      let wsCount = 0;
      while (srcIdx < lower.length && (lower[srcIdx] === ' ' || lower[srcIdx] === '\t')) {
        srcIdx += 1;
        wsCount += 1;
      }
      if (wsCount === 0) return -1;
      patIdx += 1;
      continue;
    }
    if (srcIdx >= lower.length || lower[srcIdx] !== pCh) return -1;
    srcIdx += 1;
    patIdx += 1;
  }
  return srcIdx;
}

function isValidMentionStart(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  const prev = text[atIndex - 1]!;
  return !EMAIL_OR_IDENT_BEFORE_RE.test(prev);
}

function isValidMentionEnd(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (IDENT_AFTER_RE.test(next)) return false;
  // Reject domain-like tokens such as "@vy.example.com" even at start of string.
  if (next === '.' && endIndex + 1 < text.length && DOMAIN_CHAR_RE.test(text[endIndex + 1]!)) {
    return false;
  }
  return true;
}

interface MatchedSpan {
  key: MessengerCoworkerKey;
  start: number;
  end: number;
}

function scanCoworkerMentions(
  source: string,
  keys: readonly MessengerCoworkerKey[],
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): MatchedSpan[] {
  const candidates = buildScanCandidates(keys, customNames, excludeNames);
  if (candidates.length === 0) return [];

  const nfc = source.normalize('NFC');
  const lower = nfc.toLowerCase();
  const spans: MatchedSpan[] = [];
  let i = 0;

  while (i < nfc.length) {
    if (nfc[i] === '@' && isValidMentionStart(nfc, i)) {
      let matched: ScanCandidate | null = null;
      let matchEnd = -1;
      for (const candidate of candidates) {
        const candidateEnd = matchNormalizedAliasAt(lower, i + 1, candidate.normalized);
        if (candidateEnd > i + 1 && isValidMentionEnd(nfc, candidateEnd)) {
          matched = candidate;
          matchEnd = candidateEnd;
          break;
        }
      }
      if (matched && matchEnd > i) {
        // Suppress matched human teammate mention spans so e.g. "@Ly Nguyễn" never triggers coworker "Ly".
        if (matched.kind === 'coworker' && matched.key !== null) {
          spans.push({ key: matched.key, start: i, end: matchEnd });
        }
        i = matchEnd;
        continue;
      }
    }
    i += 1;
  }

  return spans;
}

/**
 * Returns the ordered unique list of explicitly @mentioned AI coworkers (`gm`, `finance`, `marketing`, `sales`).
 * Ignores emails, fenced/inline code blocks, substrings, uninvited messages, and any alias explicitly claimed by
 * a validated human teammate mention in `excludeNames`.
 */
export function detectCoworkerMentions(
  body: string,
  customNames?: CoworkerCustomNames,
  allowedKeys: readonly MessengerCoworkerKey[] = MESSENGER_COWORKER_KEYS,
  excludeNames?: ReadonlySet<string>,
): MessengerCoworkerKey[] {
  const stripped = stripMarkdownCode(body.normalize('NFC'));
  const spans = scanCoworkerMentions(stripped, allowedKeys, customNames, excludeNames);
  const ordered: MessengerCoworkerKey[] = [];
  const seen = new Set<MessengerCoworkerKey>();
  for (const span of spans) {
    if (!seen.has(span.key)) {
      seen.add(span.key);
      ordered.push(span.key);
    }
  }
  return ordered;
}

function removeSpansPreservingText(nfc: string, spans: readonly MatchedSpan[]): string {
  if (spans.length === 0) return nfc.trim();
  let cursor = 0;
  const parts: string[] = [];
  for (const span of spans) {
    parts.push(nfc.slice(cursor, span.start));
    cursor = span.end;
  }
  parts.push(nfc.slice(cursor));
  return parts
    .join(' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

/**
 * Removes explicit @<name> tokens for the specified coworker outside code spans while preserving inline/fenced code
 * verbatim. Falls back to the trimmed message body when nothing remains.
 */
export function extractCoworkerPrompt(
  body: string,
  coworkerKey: MessengerCoworkerKey,
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): string {
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCode(nfc);
  const targetSpans = scanCoworkerMentions(stripped, [coworkerKey], customNames, excludeNames);
  if (targetSpans.length === 0) return nfc.trim();

  const cleaned = removeSpansPreservingText(nfc, targetSpans);
  return cleaned.length > 0 ? cleaned : body.trim();
}

const CONNECTOR_ONLY_RE = /^(?:va|and|cung|with|voi|hoac|or|[,;:/&+-])+$/i;
const PUNCT_ONLY_RE = /^[\s.!?,;:/&+\-()]+$/;
const TAIL_PARTICLE_SET = new Set([
  'nhe',
  'nha',
  'a',
  'voi',
  'di',
  'nao',
  'please',
  'pls',
  'plz',
  'thanks',
]);
const TAIL_PHRASE_RE = /\b(?:thank you|cam on|giup (?:em|anh|chi|minh|toi)|giup)\b/g;
const THANKS_LEAD_RE = /^(?:cam on|thanks|thank you)(?:\s+(?:em|anh|chi|ban|moi nguoi))?[,!.\s]*$/i;
const ENDS_WITH_REFERENCE_RE =
  /\b(?:roi bao|bao cho|gui cho|bao lai|nhan|gui|nhac|hoi|bao|cho|voi|tell|ask|cc|notify|inform)\s*$/i;
const CONDITIONAL_PREFIX_RE =
  /^(?:nhung|chi sau khi|sau khi|truoc khi|neu|khi|voi dieu kien|tru khi|chi khi|but|only|after|before|if|unless|provided|except|however)\b/;
const EXPLICIT_RESTRICTION_RE =
  /^(?:(?:nhung|but)\s+)?(?:chi sau khi|chi khi|tru khi|voi dieu kien|only after|only if|unless|provided)\b/;
const RAW_CONDITIONAL_EXCLUDE_RE = /^(?:nêu|những)(?!\p{L})/iu;
const COND_MARKER_RE = /(?<!\p{L})(?:thì|thi|then)(?!\p{L})|,/iu;

function isConditionalPrefix(text: string): boolean {
  const trimmed = text.trim();
  // Distinguish Vietnamese "nêu" (state/list) from "nếu" (if), and "những" (plural) from "nhưng" (but).
  if (RAW_CONDITIONAL_EXCLUDE_RE.test(trimmed)) return false;
  return CONDITIONAL_PREFIX_RE.test(stripDiacritics(trimmed).toLowerCase());
}
const LEADING_SUFFIX_SEP_RE = /^\s*(?:[.,]|(?:va|and|roi|sau do|then)(?=[\s,:]|$))/;
const LEADING_CONJ_STRIP_RE = /^(?:và|va|and|rồi|roi|sau đó|sau do|then)(?=[\s,:]|$)[,:\s]*/i;
const EXTRA_ACTION_VERB_RE =
  /^(?:hay\s+)?(?:soan|tao|lap|chuan bi|theo doi|cap nhat|ghi nhan|luu(?!\s+y\b)|nhac|gui|viet|len|sua|xoa|huy|chot|prepare|create|update|track|follow up|note(?!\s*:)|save|remind|write|edit|cancel|delete|confirm|schedule|book)\b/;
const RAW_NON_ACTION_PREFIX_RE = /^(?:đợi|chờ|lưu ý|ghi chú|chú ý|chỉ(?:\s|$))/iu;
const RAW_EXTRA_CHANGE_RE = /^(?:hãy\s+)?đổi\b/iu;
const BARE_READ_VERB_RE =
  /^(?:hay\s+)?(?:tom tat|kiem tra|xem|liet ke|bao cao|phan tich|soan nhap|viet nhap|goi y|du thao|uoc tinh|tinh thu|summarize|check|review|list|report|analyze|draft|suggest|estimate)$/i;
const NOUN_OBJECT_LEAD_RE =
  /^(?:cac|nhung|moi|tat ca|toan bo|so|danh sach|tinh hinh|chi tiet|ve|phan|du lieu|thong tin|ket qua|all|the|our|my|this|these|those|every|any|recent)\b/i;

function cleanSegmentText(text: string): string {
  // Trim only outer whitespace and punctuation so indentation inside fenced code blocks stays intact.
  return text
    .trim()
    .replace(/^[,;:\-\s]+/, '')
    .replace(/[,;:\-\s]+$/, '')
    .trim();
}

function isIndependentActionClause(text: string): boolean {
  if (isConditionalPrefix(text)) return false;
  if (detectR2R3ActionIntent(text) !== null) return true;
  const norm = stripDiacritics(text).replace(/\s+/g, ' ').trim();
  return READ_OR_DRAFT_ONLY_RE.test(norm);
}

function isNoteOrConditionLine(text: string): boolean {
  const trimmed = text.trim();
  const norm = stripDiacritics(trimmed).replace(/\s+/g, ' ').trim();
  return (
    isConditionalPrefix(trimmed) ||
    RAW_NON_ACTION_PREFIX_RE.test(trimmed) ||
    /^(?:luu y|ghi chu|chu y|note\s*:|so tai khoan|stk\b|noi dung|so tien|ngan hang|chu tai khoan|ma giao dich|bank\b|account\b|amount\b|memo\b|ref\s*:)/i.test(
      norm,
    )
  );
}

function isTrailingSplitAction(text: string): boolean {
  const trimmed = text.trim();
  const norm = stripDiacritics(trimmed).replace(/\s+/g, ' ').trim();
  if (isNoteOrConditionLine(trimmed)) {
    return false;
  }
  return (
    isIndependentActionClause(trimmed) ||
    EXTRA_ACTION_VERB_RE.test(norm) ||
    RAW_EXTRA_CHANGE_RE.test(trimmed)
  );
}

function isSplittableLeadingAction(text: string): boolean {
  if (detectR2R3ActionIntent(text) !== null) return true;
  const norm = stripDiacritics(text).replace(/\s+/g, ' ').trim();
  if (!READ_OR_DRAFT_ONLY_RE.test(norm)) return false;
  // Require an object beyond the bare read/draft verb and polite fillers so
  // "Kiểm tra @Ly và @Dy báo cáo doanh thu" stays shared instead of splitting.
  const withoutVerb = norm.replace(READ_OR_DRAFT_ONLY_RE, '').trim();
  return !isTrivialTrailingText(withoutVerb);
}

function actionIntentRank(intent: CoworkerActionIntent | null): number {
  if (!intent) return 0;
  if (intent.risk === 'R3' && intent.category === 'money') return 3;
  if (intent.risk === 'R3') return 2;
  return 1;
}

function joinCoworkerSegments(segments: readonly string[]): string {
  if (segments.length <= 1) return (segments[0] ?? '').trim();
  let out = segments[0]!;
  for (let i = 1; i < segments.length; i += 1) {
    const next = segments[i]!;
    // Keep fenced code blocks bounded by newlines so opening and closing fences stay valid Markdown.
    const nextStartsFence = /^[ \t]{0,3}(?:`{3,}|~{3,})/.test(next);
    const prevEndsFence = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(out);
    out += nextStartsFence || prevEndsFence ? `\n${next}` : `; ${next}`;
  }
  return out.trim();
}

/**
 * Returns the split index inside `groupSpans` when an explicit separator (`,`, `và`, or `and`) separates
 * the coworkers handling a leading action from the coworkers handling a trailing independent action.
 * Returns -1 when there is no explicit separator, when the trailing text starts with `,` or `:`, or when
 * multiple commas make the split ambiguous.
 */
function findActionSplitIndex(
  nfc: string,
  groupSpans: readonly MatchedSpan[],
  trailingRawAfterLast: string,
): number {
  if (groupSpans.length < 2) return -1;
  if (/^\s*[,:]/.test(trailingRawAfterLast)) return -1;

  const commaIndices: number[] = [];
  const sepIndices: number[] = [];
  for (let i = 0; i + 1 < groupSpans.length; i += 1) {
    const gap = stripDiacritics(nfc.slice(groupSpans[i]!.end, groupSpans[i + 1]!.start)).toLowerCase();
    const hasComma = gap.includes(',');
    const hasConj = /\b(?:va|and)\b/.test(gap);
    if (hasComma) commaIndices.push(i + 1);
    if (hasComma || hasConj) sepIndices.push(i + 1);
  }

  if (commaIndices.length === 1) return commaIndices[0]!;
  if (commaIndices.length === 0 && sepIndices.length === 1) return sepIndices[0]!;
  return -1;
}

function isConnectorOnlySegment(cleaned: string): boolean {
  if (cleaned.length === 0) return true;
  const normCheck = stripDiacritics(cleaned).replace(/\s+/g, ' ').trim();
  return CONNECTOR_ONLY_RE.test(normCheck);
}

function isTrivialTrailingText(cleaned: string): boolean {
  if (cleaned.length === 0) return true;
  const norm = stripDiacritics(cleaned).replace(/\s+/g, ' ').trim();
  if (norm.length === 0 || CONNECTOR_ONLY_RE.test(norm) || PUNCT_ONLY_RE.test(norm)) return true;
  const withoutPhrases = norm.replace(TAIL_PHRASE_RE, ' ');
  const tokens = withoutPhrases
    .replace(/[.!?,;:/&+\-()]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return tokens.length === 0 || tokens.every((tok) => TAIL_PARTICLE_SET.has(tok));
}

function splitClausesOutsideCode(nfc: string): Array<{ start: number; end: number }> {
  const len = nfc.length;
  const clauses: Array<{ start: number; end: number }> = [];
  let clauseStart = 0;
  let i = 0;

  while (i < len) {
    const atLineStart = i === 0 || nfc[i - 1] === '\n';
    if (atLineStart) {
      let lead = i;
      while (lead < len && lead - i < 3 && nfc[lead] === ' ') lead += 1;
      const ch = nfc[lead];
      if (ch === '`' || ch === '~') {
        let fenceLen = 0;
        while (lead + fenceLen < len && nfc[lead + fenceLen] === ch) fenceLen += 1;
        if (fenceLen >= 3) {
          let cursor = lead + fenceLen;
          while (cursor < len && nfc[cursor] !== '\n') cursor += 1;
          if (cursor < len) cursor += 1;
          while (cursor < len) {
            let closeLead = cursor;
            while (closeLead < len && closeLead - cursor < 3 && nfc[closeLead] === ' ') closeLead += 1;
            let closeLen = 0;
            while (closeLead + closeLen < len && nfc[closeLead + closeLen] === ch) closeLen += 1;
            let lineEnd = closeLead + closeLen;
            while (lineEnd < len && nfc[lineEnd] !== '\n') lineEnd += 1;
            const trailingOnlySpace =
              closeLen >= fenceLen &&
              nfc.slice(closeLead + closeLen, lineEnd).trim().length === 0;
            cursor = lineEnd < len ? lineEnd + 1 : len;
            if (trailingOnlySpace) break;
          }
          if (cursor > clauseStart) clauses.push({ start: clauseStart, end: cursor });
          clauseStart = cursor;
          i = cursor;
          continue;
        }
      }
    }

    if (nfc[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < len && nfc[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let closePos = nfc.indexOf(needle, i + tickLen);
      while (closePos !== -1) {
        const beforeIsTick = closePos > 0 && nfc[closePos - 1] === '`';
        const afterIsTick = closePos + tickLen < len && nfc[closePos + tickLen] === '`';
        if (!beforeIsTick && !afterIsTick) break;
        closePos = nfc.indexOf(needle, closePos + tickLen);
      }
      if (closePos !== -1) {
        i = closePos + tickLen;
        continue;
      }
      i += tickLen;
      continue;
    }

    if (nfc[i] === ';' || nfc[i] === '\n') {
      if (i > clauseStart) clauses.push({ start: clauseStart, end: i });
      clauseStart = i + 1;
    }
    i += 1;
  }

  if (len > clauseStart) clauses.push({ start: clauseStart, end: len });
  return clauses;
}

/**
 * Extracts the prompt segment scoped specifically to `coworkerKey` when multiple coworkers are mentioned in the same
 * message (e.g. "@Ly chuyển khoản 5 triệu; @Dy gửi báo giá"), preventing cross-coworker R2/R3 bleed.
 * Splits clauses at ';' and newlines outside markdown code blocks so each clause binds strictly to its own coworker
 * mention group, supports prefix/suffix/mention-only lines, and splits leading-action + trailing-R2/R3-action groups
 * separated by ',' or 'và' (e.g. "Chuyển khoản 5 triệu @Ly, @Dy gửi báo giá").
 */
export function extractCoworkerSegment(
  body: string,
  coworkerKey: MessengerCoworkerKey,
  customNames?: CoworkerCustomNames,
  excludeNames?: ReadonlySet<string>,
): string {
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCode(nfc);
  const allSpans = scanCoworkerMentions(stripped, MESSENGER_COWORKER_KEYS, customNames, excludeNames);
  const distinctKeys = new Set(allSpans.map((s) => s.key));
  if (distinctKeys.size <= 1) {
    return extractCoworkerPrompt(body, coworkerKey, customNames, excludeNames);
  }

  const clauses = splitClausesOutsideCode(nfc);
  const byCoworker = new Map<MessengerCoworkerKey, string[]>();
  const addFor = (keys: Iterable<MessengerCoworkerKey>, text: string): void => {
    for (const k of keys) {
      let arr = byCoworker.get(k);
      if (!arr) {
        arr = [];
        byCoworker.set(k, arr);
      }
      arr.push(text);
    }
  };

  let pendingMentions = new Set<MessengerCoworkerKey>();
  const pendingLocalText = new Map<MessengerCoworkerKey, string>();
  const pendingFallbackText = new Map<MessengerCoworkerKey, string>();
  const droppedBareMentions = new Map<MessengerCoworkerKey, string>();
  let pendingText: string[] = [];
  let lastActiveKeys = new Set<MessengerCoworkerKey>();
  let lastLeadingOnlyText: string | null = null;
  let spanIdx = 0;

  const canDeferAt = (clauseSpans: readonly MatchedSpan[], clauseEnd: number, fromEndIdx: number): boolean => {
    // Walk forward iteratively across suffix chains like "Tóm tắt @Vy, chuyển khoản 5 triệu @Ly, gửi báo giá @Dy".
    let curEnd = fromEndIdx;
    while (curEnd + 1 < clauseSpans.length) {
      const curLast = clauseSpans[curEnd]!;
      const nextFirst = clauseSpans[curEnd + 1]!;
      const rawBetween = nfc.slice(curLast.end, nextFirst.start);
      const rawBetweenNorm = stripDiacritics(rawBetween).toLowerCase();
      if (!LEADING_SUFFIX_SEP_RE.test(rawBetweenNorm)) return false;

      const betweenCleaned = cleanSegmentText(rawBetween);
      if (isTrivialTrailingText(betweenCleaned)) return false;

      const stripped = betweenCleaned.replace(/^[.,\s]+/, '').replace(LEADING_CONJ_STRIP_RE, '').trim();
      const normStripped = stripDiacritics(stripped).toLowerCase();
      if (
        !isIndependentActionClause(stripped) ||
        isConditionalPrefix(stripped) ||
        ENDS_WITH_REFERENCE_RE.test(normStripped)
      ) {
        return false;
      }

      let nextEnd = curEnd + 1;
      while (nextEnd + 1 < clauseSpans.length) {
        const nextGap = nfc.slice(clauseSpans[nextEnd]!.end, clauseSpans[nextEnd + 1]!.start);
        if (isConnectorOnlySegment(cleanSegmentText(nextGap))) {
          nextEnd += 1;
          continue;
        }
        break;
      }
      const nextLast = clauseSpans[nextEnd]!;
      const nextAfter = clauseSpans[nextEnd + 1];
      const nextTrailingRaw = nfc.slice(nextLast.end, nextAfter ? nextAfter.start : clauseEnd);
      const nextTrailing = cleanSegmentText(nextTrailingRaw);
      if (isTrivialTrailingText(nextTrailing) || !isIndependentActionClause(nextTrailing)) {
        return true;
      }
      if (!nextAfter) {
        // Support suffix chains ending in a prefix-style split group like
        // "Tóm tắt doanh thu @Vy, chuyển khoản 5 triệu @Ly, @Dy gửi báo giá",
        // or a single final mention with its own comma/period/conjunction follow-up action.
        const nextTrailingNorm = stripDiacritics(nextTrailingRaw).toLowerCase();
        if (nextEnd === curEnd + 1 && LEADING_SUFFIX_SEP_RE.test(nextTrailingNorm)) {
          return true;
        }
        return findActionSplitIndex(nfc, clauseSpans.slice(curEnd + 1, nextEnd + 1), nextTrailingRaw) > 0;
      }
      curEnd = nextEnd;
    }
    return false;
  };

  const resolvePendingMentionsOnClaim = (includeIn: Set<MessengerCoworkerKey> | null): void => {
    for (const k of pendingMentions) {
      if (pendingFallbackText.has(k)) {
        addFor([k], pendingFallbackText.get(k)!);
      } else if (includeIn) {
        includeIn.add(k);
      } else if (!droppedBareMentions.has(k)) {
        droppedBareMentions.set(k, pendingLocalText.get(k) ?? '');
      }
    }
    pendingMentions = new Set();
    pendingLocalText.clear();
    pendingFallbackText.clear();
  };

  for (const clause of clauses) {
    const clauseSpans: MatchedSpan[] = [];
    while (spanIdx < allSpans.length && allSpans[spanIdx]!.start < clause.start) {
      spanIdx += 1;
    }
    while (spanIdx < allSpans.length && allSpans[spanIdx]!.end <= clause.end) {
      clauseSpans.push(allSpans[spanIdx]!);
      spanIdx += 1;
    }

    if (clauseSpans.length === 0) {
      const text = cleanSegmentText(nfc.slice(clause.start, clause.end));
      if (!isTrivialTrailingText(text)) {
        lastLeadingOnlyText = null;
        if (pendingMentions.size > 0) {
          if (isNoteOrConditionLine(text)) {
            // Only share the previous coworker's leading-instruction fallback when this line is clearly
            // a note, wait, or condition (e.g. "ghi chú: ...", "lưu ý: ...", "đợi ...").
            const hasFallbackShare = [...pendingMentions].some((k) => pendingFallbackText.has(k));
            for (const k of pendingMentions) {
              const fb = pendingFallbackText.get(k);
              addFor([k], fb ? joinCoworkerSegments([fb, text]) : text);
            }
            if (hasFallbackShare) {
              if (lastActiveKeys.size > 0) {
                addFor(lastActiveKeys, text);
              }
              for (const k of pendingMentions) lastActiveKeys.add(k);
            } else {
              lastActiveKeys = new Set(pendingMentions);
            }
          } else {
            // Any other line (including unlisted verbs like "gọi cho khách ABC") belongs solely to pendingMentions.
            addFor(pendingMentions, text);
            lastActiveKeys = new Set(pendingMentions);
          }
          pendingMentions = new Set();
          pendingLocalText.clear();
          pendingFallbackText.clear();
        } else if (lastActiveKeys.size > 0) {
          addFor(lastActiveKeys, text);
        } else {
          pendingText.push(text);
        }
      }
      continue;
    }

    const firstSpan = clauseSpans[0]!;
    const clauseLeading = cleanSegmentText(nfc.slice(clause.start, firstSpan.start));
    const clauseHasLeading = !isTrivialTrailingText(clauseLeading);

    let gStart = 0;
    let prevHasTrailing = false;
    let deferredTrailing: string | null = null;
    while (gStart < clauseSpans.length) {
      const gFirst = clauseSpans[gStart]!;
      const gPrev = gStart > 0 ? clauseSpans[gStart - 1] : undefined;
      const gLeadingRaw = nfc.slice(gPrev ? gPrev.end : clause.start, gFirst.start);
      const gLeading = deferredTrailing ?? cleanSegmentText(gLeadingRaw);
      const hadDeferredTrailing = deferredTrailing !== null;
      deferredTrailing = null;
      const gHasUnclaimedLeading =
        hadDeferredTrailing ||
        (gStart === 0 && clauseHasLeading) ||
        (gStart > 0 && !prevHasTrailing && !isTrivialTrailingText(gLeading));

      const groupSpans: MatchedSpan[] = [gFirst];
      let gEnd = gStart;
      while (gEnd + 1 < clauseSpans.length) {
        const gap = nfc.slice(clauseSpans[gEnd]!.end, clauseSpans[gEnd + 1]!.start);
        if (isConnectorOnlySegment(cleanSegmentText(gap))) {
          gEnd += 1;
          groupSpans.push(clauseSpans[gEnd]!);
          continue;
        }
        break;
      }

      const gLast = groupSpans[groupSpans.length - 1]!;
      const gNext = clauseSpans[gEnd + 1];
      const gTrailingRaw = nfc.slice(gLast.end, gNext ? gNext.start : clause.end);
      let gTrailing = cleanSegmentText(gTrailingRaw);
      let gHasTrailing = !isTrivialTrailingText(gTrailing);
      const groupKeys = new Set<MessengerCoworkerKey>(groupSpans.map((s) => s.key));

      // Thank-you followed by a suffix-style instruction (e.g. "Cảm ơn @Vy. Chuyển khoản 5 triệu cho ABC @Ly",
      // ", ", or "Cảm ơn em @Vy, ..."): isolate the thanked group and defer the action to the next group.
      if (
        gStart === 0 &&
        gHasTrailing &&
        gNext &&
        THANKS_LEAD_RE.test(stripDiacritics(clauseLeading)) &&
        canDeferAt(clauseSpans, clause.end, gEnd)
      ) {
        resolvePendingMentionsOnClaim(null);
        for (const k of groupKeys) {
          if (!droppedBareMentions.has(k)) {
            droppedBareMentions.set(k, clauseLeading);
          }
        }
        deferredTrailing = gTrailing.replace(/^[.,\s]+/, '').replace(LEADING_CONJ_STRIP_RE, '').trim();
        lastLeadingOnlyText = null;
        prevHasTrailing = false;
        gStart = gEnd + 1;
        continue;
      }

      // Condition placed right after the addressee (e.g. "@Ly, nếu @Vy duyệt thì chuyển khoản 5 triệu cho ABC"):
      // keep the condition and action with the addressee unless a later mention owns its own trailing action.
      if (!gHasUnclaimedLeading && gHasTrailing && gNext && isConditionalPrefix(gTrailing)) {
        const restOfClause = cleanSegmentText(nfc.slice(gLast.end, clause.end));
        let laterHasOwnAction = false;
        let scanStart = gEnd + 1;
        while (scanStart < clauseSpans.length) {
          let scanEnd = scanStart;
          while (scanEnd + 1 < clauseSpans.length) {
            const gap = nfc.slice(clauseSpans[scanEnd]!.end, clauseSpans[scanEnd + 1]!.start);
            if (isConnectorOnlySegment(cleanSegmentText(gap))) {
              scanEnd += 1;
              continue;
            }
            break;
          }
          const sLast = clauseSpans[scanEnd]!;
          const sAfter = clauseSpans[scanEnd + 1];
          const sTrailing = cleanSegmentText(nfc.slice(sLast.end, sAfter ? sAfter.start : clause.end));
          if (isTrailingSplitAction(sTrailing)) {
            laterHasOwnAction = true;
            break;
          }
          scanStart = scanEnd + 1;
        }
        if (!laterHasOwnAction && isIndependentActionClause(restOfClause.split(COND_MARKER_RE).slice(1).join(' ').trim())) {
          const targetKeys = new Set<MessengerCoworkerKey>(groupKeys);
          resolvePendingMentionsOnClaim(gStart === 0 ? targetKeys : null);
          const parts: string[] = [];
          if (pendingText.length > 0) {
            parts.push(...pendingText);
            pendingText = [];
          }
          parts.push(restOfClause);
          addFor(targetKeys, joinCoworkerSegments(parts));
          for (const sp of clauseSpans.slice(gEnd + 1)) {
            if (!droppedBareMentions.has(sp.key)) {
              droppedBareMentions.set(sp.key, '');
            }
          }
          lastActiveKeys = targetKeys;
          lastLeadingOnlyText = null;
          prevHasTrailing = false;
          break;
        }
      }

      // For suffix-style instructions separated by '.', ',', 'và', or 'and' (including 3+ coworker chains like
      // "Tóm tắt doanh thu @Vy, chuyển khoản 5 triệu @Ly, gửi báo giá @Dy"), defer the intervening action when this
      // group already has its own independent leading action and the lookahead confirms a suffix chain.
      if (
        gHasUnclaimedLeading &&
        gHasTrailing &&
        gNext &&
        isSplittableLeadingAction(joinCoworkerSegments([...pendingText, gLeading])) &&
        canDeferAt(clauseSpans, clause.end, gEnd)
      ) {
        deferredTrailing = gTrailing.replace(/^[.,\s]+/, '').replace(LEADING_CONJ_STRIP_RE, '').trim();
        gTrailing = '';
        gHasTrailing = false;
      }

      const leadingForSplit = joinCoworkerSegments([...pendingText, gLeading]);
      const trailingIsSplittable =
        isIndependentActionClause(gTrailing) ||
        (detectR2R3ActionIntent(leadingForSplit) !== null && isTrailingSplitAction(gTrailing));
      const splitIdx =
        (gStart === 0 || hadDeferredTrailing) &&
        gHasUnclaimedLeading &&
        gHasTrailing &&
        isSplittableLeadingAction(leadingForSplit) &&
        trailingIsSplittable
          ? findActionSplitIndex(nfc, groupSpans, gTrailingRaw)
          : -1;

      // Check thank-you comma split independently of gHasUnclaimedLeading so forms like
      // "Cảm ơn @Vy và @Dy, @Ly chuyển khoản 5 triệu", "Cảm ơn @Vy, @Dy, @Ly ...", and
      // "Cảm ơn em @Vy, @Ly chuyển khoản 5 triệu" are all isolated.
      let thanksCommaIdx = -1;
      if (
        gStart === 0 &&
        gHasTrailing &&
        groupSpans.length > 1 &&
        THANKS_LEAD_RE.test(stripDiacritics(clauseLeading))
      ) {
        const commaIndices: number[] = [];
        for (let i = 0; i + 1 < groupSpans.length; i += 1) {
          if (nfc.slice(groupSpans[i]!.end, groupSpans[i + 1]!.start).includes(',')) {
            commaIndices.push(i + 1);
          }
        }
        if (commaIndices.length >= 1) thanksCommaIdx = commaIndices[commaIndices.length - 1]!;
      }

      const condParts = gLeadingRaw.split(COND_MARKER_RE);
      const hasCompletedCondMarker = condParts.length > 1;
      const condAfterMarker = condParts.slice(1).join(' ').trim();
      // Only treat a condition as owning its own action when an action appears AFTER a completed marker
      // (so "nhưng chỉ sau khi gửi báo giá @Dy" stays attached as a restriction on the preceding payment).
      const hasCondOwnedAction =
        hasCompletedCondMarker && condAfterMarker.length > 0 && isTrailingSplitAction(condAfterMarker);
      // When the marker sits directly before the mention (condAfterMarker empty), accept any non-trivial trailing
      // text (e.g. "Sau khi khách duyệt, @Dy soạn hợp đồng" or "Nếu khách đồng ý thì @Dy gọi cho khách").
      const currentOwnsCondAction =
        hasCompletedCondMarker &&
        (condAfterMarker.length === 0 ? gHasTrailing : isTrailingSplitAction(gTrailing));
      if (
        gStart === 0 &&
        gHasUnclaimedLeading &&
        isConditionalPrefix(gLeading) &&
        !hasCondOwnedAction &&
        !currentOwnsCondAction
      ) {
        if (gNext) {
          // Check if a later group after a completed condition marker (e.g. "thì"/"then"/',') owns an independent
          // action (either after the target mention or between the marker and the target mention).
          let targetStart = gEnd + 1;
          let foundDeferredAction = false;
          let sawNotifyRefAction = false;
          while (targetStart < clauseSpans.length) {
            let targetEnd = targetStart;
            while (targetEnd + 1 < clauseSpans.length) {
              const gap = nfc.slice(clauseSpans[targetEnd]!.end, clauseSpans[targetEnd + 1]!.start);
              if (isConnectorOnlySegment(cleanSegmentText(gap))) {
                targetEnd += 1;
                continue;
              }
              break;
            }
            const tLast = clauseSpans[targetEnd]!;
            const tAfter = clauseSpans[targetEnd + 1];
            const tTrailing = cleanSegmentText(nfc.slice(tLast.end, tAfter ? tAfter.start : clause.end));
            const prefixBeforeTarget = nfc.slice(clause.start, clauseSpans[targetStart]!.start);
            const prefixParts = prefixBeforeTarget.split(COND_MARKER_RE);
            const prefixAfterMarker = prefixParts.slice(1).join(' ').trim();
            const prefixEndsWithRef = ENDS_WITH_REFERENCE_RE.test(
              stripDiacritics(prefixAfterMarker).toLowerCase(),
            );
            if (prefixParts.length > 1 && prefixEndsWithRef && isIndependentActionClause(prefixAfterMarker)) {
              sawNotifyRefAction = true;
            }
            const targetOwnsAction =
              detectR2R3ActionIntent(tTrailing) !== null ||
              (prefixParts.length > 1 &&
                ((prefixAfterMarker.length === 0 && !isTrivialTrailingText(tTrailing)) ||
                  isTrailingSplitAction(tTrailing) ||
                  (!prefixEndsWithRef && isIndependentActionClause(prefixAfterMarker))));
            if (targetOwnsAction) {
              foundDeferredAction = true;
              break;
            }
            targetStart = targetEnd + 1;
          }
          if (sawNotifyRefAction && !foundDeferredAction && lastActiveKeys.size > 0) {
            // Do not hand a conditional payment ending in "rồi báo @Dy" to the notified coworker.
            const wholeClause = cleanSegmentText(nfc.slice(clause.start, clause.end));
            addFor(lastActiveKeys, wholeClause);
            resolvePendingMentionsOnClaim(null);
            for (const sp of clauseSpans) {
              if (!droppedBareMentions.has(sp.key)) {
                droppedBareMentions.set(sp.key, '');
              }
            }
            lastLeadingOnlyText = null;
            prevHasTrailing = false;
            break;
          }
          if (foundDeferredAction) {
            // Defer the condition prefix to the action-owning group (even when lastActiveKeys is empty,
            // e.g. "Nếu @Vy duyệt thì @Ly chuyển khoản 5 triệu").
            const targetFirst = clauseSpans[targetStart]!;
            deferredTrailing = cleanSegmentText(nfc.slice(clause.start, targetFirst.start));
            resolvePendingMentionsOnClaim(null);
            for (const sp of clauseSpans.slice(0, targetStart)) {
              if (!droppedBareMentions.has(sp.key)) {
                droppedBareMentions.set(sp.key, '');
              }
            }
            lastLeadingOnlyText = null;
            prevHasTrailing = false;
            gStart = targetStart;
            continue;
          }
        }
        const normCondLeading = stripDiacritics(gLeading).toLowerCase();
        const isExplicitRestriction = EXPLICIT_RESTRICTION_RE.test(normCondLeading);
        const hasLaterClauseMention = spanIdx < allSpans.length;
        if (lastActiveKeys.size > 0 && (isExplicitRestriction || !isTrailingSplitAction(gTrailing))) {
          // Keep a conditional restriction on a new line or after ';' attached to the payment/task it restricts
          // (including two-approver conditions like "...\nnhưng chỉ sau khi @Vy duyệt và @Dy xác nhận" and read
          // verification steps like "...\nnhưng chỉ sau khi @Vy kiểm tra số dư"), while leaving sequencing phrases
          // with an independent action (e.g. "; sau khi xong @Dy gửi báo giá") with the mentioned coworker.
          const wholeClause = cleanSegmentText(nfc.slice(clause.start, clause.end));
          addFor(lastActiveKeys, wholeClause);
          resolvePendingMentionsOnClaim(null);
          for (const sp of clauseSpans) {
            if (!droppedBareMentions.has(sp.key)) {
              droppedBareMentions.set(sp.key, '');
            }
          }
          lastLeadingOnlyText = null;
          prevHasTrailing = false;
          break;
        }
        if (
          lastActiveKeys.size === 0 &&
          pendingText.length > 0 &&
          hasLaterClauseMention &&
          (isExplicitRestriction || !isTrailingSplitAction(gTrailing))
        ) {
          // Keep an unclaimed payment line's condition (e.g. "Chuyển khoản 5 triệu\nnếu @Vy duyệt\n@Ly")
          // attached to pendingText instead of giving the payment to the referenced approver.
          pendingText.push(cleanSegmentText(nfc.slice(clause.start, clause.end)));
          for (const sp of clauseSpans) {
            if (!droppedBareMentions.has(sp.key)) {
              droppedBareMentions.set(sp.key, '');
            }
          }
          lastLeadingOnlyText = null;
          prevHasTrailing = false;
          break;
        }
        if (
          lastActiveKeys.size === 0 &&
          pendingText.length > 0 &&
          !hasLaterClauseMention &&
          gNext &&
          (isExplicitRestriction || !isTrailingSplitAction(gTrailing))
        ) {
          // Same-clause condition with no later clause (e.g. "Chuyển khoản 5 triệu\nsau khi @Vy duyệt, @Ly nhé"):
          // bind pendingText plus the condition text to the final mention group in this clause.
          let finalStart = gEnd + 1;
          while (finalStart < clauseSpans.length) {
            let finalEnd = finalStart;
            while (finalEnd + 1 < clauseSpans.length) {
              const gap = nfc.slice(clauseSpans[finalEnd]!.end, clauseSpans[finalEnd + 1]!.start);
              if (isConnectorOnlySegment(cleanSegmentText(gap))) {
                finalEnd += 1;
                continue;
              }
              break;
            }
            if (finalEnd + 1 >= clauseSpans.length) break;
            finalStart = finalEnd + 1;
          }
          const finalSpans = clauseSpans.slice(finalStart);
          const finalKeys = new Set<MessengerCoworkerKey>(finalSpans.map((sp) => sp.key));
          const condPrefix = cleanSegmentText(nfc.slice(clause.start, clauseSpans[finalStart]!.start));
          const parts = [...pendingText, condPrefix].filter((p) => p.length > 0);
          addFor(finalKeys, joinCoworkerSegments(parts));
          for (const sp of clauseSpans.slice(0, finalStart)) {
            if (!droppedBareMentions.has(sp.key)) {
              droppedBareMentions.set(sp.key, '');
            }
          }
          pendingText = [];
          lastActiveKeys = finalKeys;
          lastLeadingOnlyText = null;
          prevHasTrailing = false;
          break;
        }
      }

      if (splitIdx > 0) {
        // Split only at an unambiguous explicit separator (',', 'và', or 'and') when BOTH sides are independent
        // actions, e.g. "Chuyển khoản 5 triệu cho ABC @Ly, @Dy và @Uy tóm tắt chiến dịch".
        const earlierKeys = new Set<MessengerCoworkerKey>(groupSpans.slice(0, splitIdx).map((s) => s.key));
        const laterKeys = new Set<MessengerCoworkerKey>(groupSpans.slice(splitIdx).map((s) => s.key));
        resolvePendingMentionsOnClaim(earlierKeys);
        const earlierParts: string[] = [];
        if (pendingText.length > 0) {
          earlierParts.push(...pendingText);
          pendingText = [];
        }
        earlierParts.push(gLeading);
        addFor(earlierKeys, joinCoworkerSegments(earlierParts));
        addFor(laterKeys, gTrailing);
        lastActiveKeys = laterKeys;
        lastLeadingOnlyText = null;
      } else if (thanksCommaIdx > 0) {
        // Thank-you followed by a comma (e.g. "Cảm ơn @Vy và @Dy, @Ly chuyển khoản 5 triệu"): do not pass the trailing
        // action to the thanked coworkers (or any earlier pending bare mention); keep pending leading lines.
        resolvePendingMentionsOnClaim(null);
        for (const thanked of groupSpans.slice(0, thanksCommaIdx)) {
          if (!droppedBareMentions.has(thanked.key)) {
            droppedBareMentions.set(thanked.key, clauseLeading);
          }
        }
        const laterKeys = new Set<MessengerCoworkerKey>(groupSpans.slice(thanksCommaIdx).map((s) => s.key));
        const laterParts: string[] = [];
        if (pendingText.length > 0) {
          laterParts.push(...pendingText);
          pendingText = [];
        }
        laterParts.push(gTrailing);
        addFor(laterKeys, joinCoworkerSegments(laterParts));
        lastActiveKeys = laterKeys;
        lastLeadingOnlyText = null;
      } else if (
        pendingText.length > 0 &&
        gStart === 0 &&
        !gHasTrailing &&
        (gNext !== undefined || spanIdx < allSpans.length) &&
        THANKS_LEAD_RE.test(stripDiacritics(clauseLeading))
      ) {
        // Do not let a thanked coworker (with or without a pronoun like "Cảm ơn em @Vy; @Ly ...")
        // claim pending leading instructions before a later coworker clause.
        for (const k of groupKeys) {
          if (!droppedBareMentions.has(k)) {
            droppedBareMentions.set(k, clauseLeading);
          }
        }
      } else if (gHasUnclaimedLeading || gHasTrailing) {
        const targetKeys = new Set<MessengerCoworkerKey>(groupKeys);
        resolvePendingMentionsOnClaim(gStart === 0 ? targetKeys : null);
        const consumedPending: string[] = [];
        if (pendingText.length > 0) {
          consumedPending.push(...pendingText);
          pendingText = [];
        }
        const semiParts: string[] = [...consumedPending];
        if (gHasUnclaimedLeading) semiParts.push(gLeading);
        if (gHasTrailing) semiParts.push(gTrailing);
        const semiJoined = joinCoworkerSegments(semiParts);
        let chosen = semiJoined;
        // Space-join only the two halves surrounding inline mentions (keeping pending lines separated by '; ')
        // when it either surfaces a strictly higher-risk R2/R3 intent (R3 money > R3 spend > R2 > null) OR
        // restores a bare read-only verb + noun-object phrase (e.g. "Tóm tắt @Vy @Ly các giao dịch chuyển khoản").
        if (gHasUnclaimedLeading && gHasTrailing) {
          const inlineJoined = joinCoworkerSegments([...consumedPending, `${gLeading} ${gTrailing}`]);
          const isSplitReadVerbObject =
            BARE_READ_VERB_RE.test(stripDiacritics(gLeading).trim()) &&
            NOUN_OBJECT_LEAD_RE.test(stripDiacritics(gTrailing).trim());
          if (
            isSplitReadVerbObject ||
            actionIntentRank(detectR2R3ActionIntent(inlineJoined)) >
              actionIntentRank(detectR2R3ActionIntent(semiJoined))
          ) {
            chosen = inlineJoined;
          }
        }
        addFor(targetKeys, chosen);
        lastActiveKeys = targetKeys;
        lastLeadingOnlyText = !gHasTrailing ? chosen : null;
      } else if (pendingText.length > 0) {
        const pendingJoined = joinCoworkerSegments(pendingText);
        addFor(groupKeys, pendingJoined);
        lastActiveKeys = groupKeys;
        lastLeadingOnlyText = pendingJoined;
        pendingMentions = new Set();
        pendingLocalText.clear();
        pendingFallbackText.clear();
        pendingText = [];
      } else if (gStart > 0 && prevHasTrailing) {
        // Bare mention referenced inside an already-claimed clause (e.g. "@Ly chuyển khoản 5 triệu rồi báo @Vy nhé"):
        // keep only its own trailing modifier (or "@<name>" fallback) so it never inherits the previous group's action
        // or takes over continuation lines via lastActiveKeys.
        for (const k of groupKeys) {
          if (!droppedBareMentions.has(k)) {
            droppedBareMentions.set(k, gTrailing);
          }
        }
      } else if (lastLeadingOnlyText !== null && !gHasTrailing) {
        const localSnippet = [gLeading, gTrailing].filter((s) => s.length > 0).join(' ');
        const isPureBareMention =
          localSnippet.length === 0 || isConnectorOnlySegment(localSnippet) || PUNCT_ONLY_RE.test(localSnippet);
        if (isPureBareMention) {
          // Hold as pending with lastLeadingOnlyText as its EOF fallback so a following instruction line
          // (e.g. "Chuyển khoản 5 triệu @Ly\n@Dy\ngửi báo giá") binds only to @Dy instead of inheriting @Ly's action.
          for (const k of groupKeys) {
            pendingMentions.add(k);
            if (!pendingFallbackText.has(k)) {
              pendingFallbackText.set(k, lastLeadingOnlyText);
            }
          }
        } else {
          // Thank-you or remark after a suffix-style instruction (e.g. "Chuyển khoản 5 triệu @Ly; cảm ơn @Vy"):
          // keep only its own local text so the thanked coworker never inherits the previous R3 action.
          for (const k of groupKeys) {
            if (!droppedBareMentions.has(k)) {
              droppedBareMentions.set(k, localSnippet);
            }
          }
        }
      } else {
        const localSnippet = [gLeading, gTrailing].filter((s) => s.length > 0).join(' ');
        // Only carry bare mentions forward as co-addressees when their local text is empty, connector-only, or
        // punctuation-only (not thank-you remarks like "Cảm ơn @Vy; @Ly chuyển khoản 5 triệu").
        if (localSnippet.length === 0 || isConnectorOnlySegment(localSnippet) || PUNCT_ONLY_RE.test(localSnippet)) {
          for (const k of groupKeys) {
            pendingMentions.add(k);
            if (!pendingLocalText.has(k)) {
              pendingLocalText.set(k, localSnippet);
            }
          }
        } else {
          for (const k of groupKeys) {
            if (!droppedBareMentions.has(k)) {
              droppedBareMentions.set(k, localSnippet);
            }
          }
        }
      }

      prevHasTrailing = gHasTrailing;
      gStart = gEnd + 1;
    }
  }

  if (pendingText.length > 0) {
    // Never silently discard unclaimed leading text at end-of-input.
    const remaining = joinCoworkerSegments(pendingText);
    if (lastActiveKeys.size > 0) {
      addFor(lastActiveKeys, remaining);
    } else if (byCoworker.size === 0) {
      return removeSpansPreservingText(nfc, allSpans) || body.trim();
    }
  }

  if (pendingMentions.size > 0) {
    // Flush any pending mention that has a deferred leading-text fallback; otherwise drop trailing bare mentions
    // when another coworker already claimed text (e.g. "@Ly chuyển khoản 5 triệu; cảm ơn @Vy nhé").
    for (const k of pendingMentions) {
      if (pendingFallbackText.has(k)) {
        addFor([k], pendingFallbackText.get(k)!);
      } else if (byCoworker.size > 0 && !droppedBareMentions.has(k)) {
        droppedBareMentions.set(k, pendingLocalText.get(k) ?? '');
      }
    }
  }

  const targetSegments = byCoworker.get(coworkerKey);
  if (targetSegments && targetSegments.length > 0) {
    // Preserve clause boundaries between separate mention groups so downstream R2/R3 intent
    // classification cannot let a leading read-only clause mask a later imperative.
    return joinCoworkerSegments(targetSegments);
  }

  if (droppedBareMentions.has(coworkerKey)) {
    const local = droppedBareMentions.get(coworkerKey) ?? '';
    if (local.length > 0) return local;
    const mentionLabel = customNames?.[coworkerKey]?.trim() || COWORKER_ROSTER[coworkerKey];
    return `@${mentionLabel}`;
  }

  // No clause matched any mention group for this coworker (e.g. trailing bare mentions): strip all coworker mentions.
  const shared = removeSpansPreservingText(nfc, allSpans);
  return shared.length > 0 ? shared : body.trim();
}

export interface CoworkerActionIntent {
  readonly risk: 'R2' | 'R3';
  readonly category: 'money' | 'outbound' | 'spend';
  readonly labelVi: string;
}

function stripDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

// Read-only / drafting prefixes that exempt a single clause when asking for analysis, summaries, or drafts rather than execution.
const READ_OR_DRAFT_ONLY_RE =
  /^(?:hay\s+)?(?:tom tat|kiem tra|xem|liet ke|bao cao|phan tich|soan nhap|viet nhap|goi y|du thao|uoc tinh|tinh thu|summarize|check|review|list|report|analyze|draft|suggest|estimate)\b/;

// Clause splitters so compound prompts like "Kiểm tra giúp rồi chuyển khoản 25 triệu" or "Xem lại và xuất hóa đơn ngay"
// cannot bypass R2/R3 gating by starting with a read-only prefix.
const CLAUSE_SPLIT_RE =
  /[.!?;:,\n]+|\b(?:roi|sau do|xong|tiep theo|dong thoi|va|then|and then|after that|afterwards|and)\b/g;

// R3 money movement / ledger posting / payroll / e-invoice issuance imperatives.
const R3_MONEY_RE =
  /\b(?:chuyen tien|chuyen khoan|thanh toan|chi tien|lap phieu chi|ghi so|hach toan|xuat hoa don|phat hanh hoa don|tra luong|chi luong|giai ngan|duyet chi|transfer money|wire funds|pay (?:the )?(?:invoice|bill|supplier|vendor)|execute payment|post (?:the )?(?:journal|voucher|entry)|issue (?:the )?(?:e-?invoice|invoice)|run payroll|disburse)\b/;

// R3 ad spend / campaign launch / budget raise imperatives.
const R3_SPEND_RE =
  /\b(?:tang ngan sach|chay quang cao|bat chien dich|tang budget|chi quang cao|launch (?:the )?(?:ad|campaign)|raise (?:the )?(?:ad )?budget|increase (?:the )?ad spend|resume (?:the )?(?:ad|campaign))\b/;

// R2 external outbound communication / public publishing imperatives.
const R2_OUTBOUND_RE =
  /\b(?:gui email|gui mail|gui tin nhan|gui bao gia|gui zns|gui zalo|gui sms|gui nhac no|dang bai|xuat ban bai|phat song|send (?:an? )?(?:email|message|quote|zns|sms|reminder)|publish (?:the )?(?:post|article)|broadcast)\b/;

/**
 * Deterministic classifier for R2/R3 money, ad spend, or external outbound action requests in Messenger mentions.
 * Splits compound prompts into clauses so a leading read/draft verb cannot exempt a chained imperative,
 * and returns the highest-risk match (R3 money > R3 spend > R2 outbound).
 * When matched, the coworker dispatcher MUST enqueue a tainted ludy_kernel.proposal instead of executing directly.
 */
export function detectR2R3ActionIntent(prompt: string): CoworkerActionIntent | null {
  // Split into clauses BEFORE collapsing newlines so multiline prompts like
  // "Kiểm tra số dư\nChuyển khoản 25 triệu" never bypass R2/R3 gating.
  const raw = stripDiacritics(prompt).trim();
  if (raw.length === 0) return null;

  const clauses = raw
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter((c) => c.length > 0);

  let matched: CoworkerActionIntent | null = null;
  for (const clause of clauses) {
    if (READ_OR_DRAFT_ONLY_RE.test(clause)) continue;

    if (R3_MONEY_RE.test(clause)) {
      return { risk: 'R3', category: 'money', labelVi: 'Giao dịch tài chính / kế toán' };
    }
    if (R3_SPEND_RE.test(clause)) {
      matched = { risk: 'R3', category: 'spend', labelVi: 'Ngân sách / chiến dịch quảng cáo' };
      continue;
    }
    if (matched === null && R2_OUTBOUND_RE.test(clause)) {
      matched = { risk: 'R2', category: 'outbound', labelVi: 'Gửi thông điệp / xuất bản ra ngoài' };
    }
  }
  return matched;
}
