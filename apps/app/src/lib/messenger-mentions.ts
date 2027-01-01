// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for Ludy Chat unified @mention autocomplete, mention pill tokenization,
// unhired coworker notice detection, and inline R2/R3 approval card parsing (#13436, Refs #13378).
import {
  COWORKER_ROSTER,
  MESSENGER_COWORKER_KEYS,
  MESSENGER_MAX_MENTIONS,
  type MessengerApprovalCardView,
  type MessengerChannelMemberRole,
  type MessengerCoworkerKey,
  type MessengerCoworkerReadiness,
  type MessengerMentionCandidateCoworker,
  type MessengerMentionCandidatesResult,
} from '@ludy/kernel-contract';
import type { AiAvailabilityStatus } from './ai-availability.ts';

export interface MentionQueryRange {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export interface UnifiedHumanMentionCandidate {
  readonly kind: 'human';
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly role: MessengerChannelMemberRole | null;
  readonly isSelf: boolean;
}

export interface UnifiedCoworkerMentionCandidate {
  readonly kind: 'coworker';
  readonly id: string;
  readonly coworkerKey: MessengerCoworkerKey;
  readonly displayName: string;
  readonly defaultName: string;
  readonly roleTitle: string;
  readonly readiness: MessengerCoworkerReadiness;
}

export type UnifiedMentionCandidate =
  | UnifiedHumanMentionCandidate
  | UnifiedCoworkerMentionCandidate;

export interface MentionCandidateGroups {
  readonly humans: readonly UnifiedHumanMentionCandidate[];
  readonly coworkers: readonly UnifiedCoworkerMentionCandidate[];
  readonly flat: readonly UnifiedMentionCandidate[];
}

export interface PickedHumanMention {
  readonly userId: string;
  readonly displayName: string;
}

export type MessageBodySegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'me'; readonly text: string; readonly userId: string }
  | { readonly kind: 'human'; readonly text: string; readonly userId?: string | undefined }
  | { readonly kind: 'coworker'; readonly text: string; readonly coworkerKey: MessengerCoworkerKey };

const EMAIL_OR_IDENT_BEFORE_RE = /[\p{L}\p{N}._%+-]/u;
const IDENT_AFTER_RE = /[\p{L}\p{N}_]/u;
const DOMAIN_CHAR_RE = /[\p{L}\p{N}]/u;

/** Normalizes text for Vietnamese diacritic-insensitive, case-insensitive mention search. */
export function normalizeMentionSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeMentionAlias(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isValidMentionStart(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  const prev = text[atIndex - 1] ?? '';
  return !EMAIL_OR_IDENT_BEFORE_RE.test(prev);
}

function isValidMentionEnd(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex] ?? '';
  if (IDENT_AFTER_RE.test(next)) return false;
  if (next === '.' && endIndex + 1 < text.length && DOMAIN_CHAR_RE.test(text[endIndex + 1] ?? '')) {
    return false;
  }
  return true;
}

/**
 * Linear single-pass markdown code stripper preserving exact 1:1 character offsets (matching backend
 * `modules/messenger/src/coworker-mention.ts`), so `@mentions` inside inline or fenced code are ignored.
 */
export function stripMarkdownCodePreservingOffsets(body: string): string {
  const len = body.length;
  const out: string[] = [];
  let i = 0;

  while (i < len) {
    const atLineStart = i === 0 || body[i - 1] === '\n';
    if (atLineStart) {
      let lead = i;
      while (lead < len && lead - i < 3 && body[lead] === ' ') lead += 1;
      const ch = body[lead];
      if (ch === '`' || ch === '~') {
        let fenceLen = 0;
        while (lead + fenceLen < len && body[lead + fenceLen] === ch) fenceLen += 1;
        if (fenceLen >= 3) {
          let cursor = lead + fenceLen;
          while (cursor < len && body[cursor] !== '\n') cursor += 1;
          if (cursor < len) cursor += 1;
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

    if (body[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < len && body[i + tickLen] === '`') tickLen += 1;
      const needle = '`'.repeat(tickLen);
      let closePos = body.indexOf(needle, i + tickLen);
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
      out.push(needle);
      i += tickLen;
      continue;
    }

    out.push(body[i]!);
    i += 1;
  }

  return out.join('');
}

/**
 * Detects an active `@query` mention token immediately preceding the textarea caret.
 * Returns null if `@` is attached to an email/identifier or if whitespace follows `@`.
 */
export function findActiveMentionQuery(text: string, cursor: number): MentionQueryRange | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (!isValidMentionStart(before, at)) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query) || query.length > 60) return null;
  return { start: at, end: safeCursor, query };
}

function matchRank(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  const norm = normalizeMentionSearchText(haystack);
  if (norm.startsWith(needle)) return 0;
  if (norm.split(' ').some((part) => part.startsWith(needle))) return 1;
  const compact = norm.replace(/\s+/g, '');
  if (compact.startsWith(needle)) return 2;
  // Require >= 3 chars for mid-word substring matching so short queries like "@uy" never
  // match Vietnamese surnames like "Nguyễn" ("ng-uy-en") ahead of the coworker.
  if (needle.length >= 3 && (norm.includes(needle) || compact.includes(needle))) return 3;
  return -1;
}

/** Merges base channel mention candidates with server-searched candidates (for channels with >= 50 members). */
export function mergeMentionCandidates(
  base: MessengerMentionCandidatesResult | undefined,
  searched: MessengerMentionCandidatesResult | undefined,
): MessengerMentionCandidatesResult | undefined {
  if (!base && !searched) return undefined;
  if (!searched || searched.humans.length === 0) return base;
  if (!base) return searched;
  const seen = new Set(base.humans.map((h) => h.userId.toLowerCase()));
  const extraHumans = searched.humans.filter((h) => !seen.has(h.userId.toLowerCase()));
  if (extraHumans.length === 0) return base;
  return {
    humans: [...base.humans, ...extraHumans],
    coworkers: base.coworkers.length > 0 ? base.coworkers : searched.coworkers,
  };
}

export function buildFallbackCoworkers(
  gmName?: string,
  customNames?: Partial<Record<MessengerCoworkerKey, string>>,
): MessengerMentionCandidateCoworker[] {
  const defaults: Record<MessengerCoworkerKey, string> = {
    gm: gmName?.trim() || COWORKER_ROSTER.gm,
    finance: customNames?.finance?.trim() || COWORKER_ROSTER.finance,
    marketing: customNames?.marketing?.trim() || COWORKER_ROSTER.marketing,
    sales: customNames?.sales?.trim() || COWORKER_ROSTER.sales,
  };
  return MESSENGER_COWORKER_KEYS.map((key) => ({
    coworkerKey: key,
    displayName: defaults[key],
    defaultName: COWORKER_ROSTER[key],
    roleTitle: '',
    readiness: key === 'gm' ? 'active' : 'unhired',
  }));
}

export interface BuildMentionGroupsOptions {
  readonly currentUserId?: string | undefined;
  readonly gmName?: string | undefined;
  readonly humanLimit?: number | undefined;
  readonly aiStatus?: AiAvailabilityStatus | undefined;
}

/**
 * Filters and ranks unified `@mention` candidates into two groups: channel teammates and AI coworkers.
 * Supports Vietnamese diacritic-insensitive prefix/substring matching and compact (space-stripped) matching.
 */
export function buildMentionCandidateGroups(
  data: MessengerMentionCandidatesResult | undefined,
  query: string,
  options: BuildMentionGroupsOptions = {},
): MentionCandidateGroups {
  const needle = normalizeMentionSearchText(query);
  const currentLower = options.currentUserId?.toLowerCase() ?? null;
  const humanLimit = options.humanLimit ?? 12;

  const humanRanked: Array<{ rank: number; item: UnifiedHumanMentionCandidate }> = [];
  for (const human of data?.humans ?? []) {
    const label = human.displayName?.trim() ?? '';
    if (label.length === 0) continue;
    const rank = matchRank(label, needle);
    if (rank < 0) continue;
    const isSelf = currentLower !== null && human.userId.toLowerCase() === currentLower;
    humanRanked.push({
      rank: isSelf ? rank + 10 : rank,
      item: {
        kind: 'human',
        id: `human:${human.userId.toLowerCase()}`,
        userId: human.userId,
        displayName: label,
        role: human.role,
        isSelf,
      },
    });
  }
  humanRanked.sort((a, b) => a.rank - b.rank || a.item.displayName.localeCompare(b.item.displayName));
  const humans = humanRanked.slice(0, humanLimit).map((entry) => entry.item);

  const sourceCoworkers =
    data?.coworkers && data.coworkers.length > 0
      ? data.coworkers
      : buildFallbackCoworkers(options.gmName);

  const coworkerRanked: Array<{ rank: number; order: number; item: UnifiedCoworkerMentionCandidate }> = [];
  for (const [idx, cw] of sourceCoworkers.entries()) {
    const ranks = [
      matchRank(cw.displayName, needle),
      matchRank(cw.defaultName, needle),
      matchRank(cw.roleTitle, needle),
      matchRank(cw.coworkerKey, needle),
    ].filter((r) => r >= 0);
    if (ranks.length === 0) continue;
    const bestRank = Math.min(...ranks);
    coworkerRanked.push({
      rank: bestRank,
      order: idx,
      item: {
        kind: 'coworker',
        id: `coworker:${cw.coworkerKey}`,
        coworkerKey: cw.coworkerKey,
        displayName: cw.displayName,
        defaultName: cw.defaultName,
        roleTitle: cw.roleTitle,
        readiness: cw.readiness,
      },
    });
  }
  coworkerRanked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const coworkers = coworkerRanked.map((entry) => entry.item);

  return {
    humans,
    coworkers,
    flat: [...humans, ...coworkers],
  };
}

/**
 * Replaces the active `@query` range with a canonical `@<Name> ` token and returns the updated text + caret offset.
 */
export function insertMentionToken(
  text: string,
  range: MentionQueryRange,
  displayName: string,
  maxLength = 10_000,
): { nextText: string; nextCursor: number; token: string } | null {
  const cleanName = displayName.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (cleanName.length === 0) return null;
  const token = `@${cleanName} `;
  const nextText = `${text.slice(0, range.start)}${token}${text.slice(range.end)}`;
  if (nextText.length > maxLength) return null;
  return {
    nextText,
    nextCursor: range.start + token.length,
    token,
  };
}

/** Counts how many valid `@<alias>` tokens appear (outside code blocks and email addresses) in `body`. */
function countMentionAliasOccurrences(body: string, alias: string): number {
  const normAlias = normalizeMentionAlias(alias);
  if (normAlias.length === 0) return 0;
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCodePreservingOffsets(nfc);
  const lower = stripped.toLowerCase();
  let count = 0;
  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] === '@' && isValidMentionStart(stripped, i)) {
      const end = i + 1 + normAlias.length;
      if (end <= lower.length && lower.slice(i + 1, end) === normAlias && isValidMentionEnd(stripped, end)) {
        count += 1;
        i = end;
        continue;
      }
    }
    i += 1;
  }
  return count;
}

/**
 * Prunes tracked human picks against the current draft so deleting or replacing a mention
 * (including replacing teammate A with teammate B who shares the same displayName) never
 * leaves stale UUIDs behind. Keeps the most recent N picks for each displayName where N is
 * the number of `@<displayName>` tokens remaining in `body`.
 */
export function prunePickedHumansToDraft(
  body: string,
  pickedHumans: readonly PickedHumanMention[],
): PickedHumanMention[] {
  if (pickedHumans.length === 0) return [];
  const counts = new Map<string, number>();
  const remaining = new Map<string, number>();
  for (const item of pickedHumans) {
    const norm = normalizeMentionAlias(item.displayName);
    if (!counts.has(norm)) {
      const c = countMentionAliasOccurrences(body, norm);
      counts.set(norm, c);
      remaining.set(norm, c);
    }
  }
  // Walk backwards so newer picks win when replacing an older pick of the same displayName.
  const keptReversed: PickedHumanMention[] = [];
  const seenIds = new Set<string>();
  for (let idx = pickedHumans.length - 1; idx >= 0; idx -= 1) {
    const item = pickedHumans[idx]!;
    const norm = normalizeMentionAlias(item.displayName);
    const left = remaining.get(norm) ?? 0;
    const lowerId = item.userId.toLowerCase();
    if (left <= 0 || seenIds.has(lowerId)) continue;
    remaining.set(norm, left - 1);
    seenIds.add(lowerId);
    keptReversed.push(item);
  }
  return keptReversed.reverse();
}

/**
 * Resolves the exact human `mentions: string[]` UUIDs to submit to `messenger.message.send`.
 * Uses a single-pass longest-alias-first scanner (outside code blocks and emails) so:
 * - Explicitly picked teammates whose `@Name` remains in `body` are attached cleanly.
 * - Unambiguous manually-typed `@<displayName>` teammates that do NOT collide with an AI
 *   coworker alias or a longer matched mention (e.g. `@An` inside `@An Bình`) are resolved.
 * - Deduplicates and caps at `MESSENGER_MAX_MENTIONS` (25).
 */
export function resolveSubmissionMentions(
  body: string,
  pickedHumans: readonly PickedHumanMention[],
  candidates: MessengerMentionCandidatesResult | undefined,
  pickedCoworkerAliases: ReadonlySet<string> = new Set(),
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  const pushId = (userId: string) => {
    const lower = userId.toLowerCase();
    if (seen.has(lower) || ids.length >= MESSENGER_MAX_MENTIONS) return;
    seen.add(lower);
    ids.push(lower);
  };

  const allowedHumanIds =
    candidates !== undefined
      ? new Set(candidates.humans.map((h) => h.userId.toLowerCase()))
      : null;

  // 1. Collect valid picked human UUIDs grouped by normalized displayName.
  const pickedByNorm = new Map<string, string[]>();
  for (const picked of pickedHumans) {
    if (allowedHumanIds && !allowedHumanIds.has(picked.userId.toLowerCase())) continue;
    const norm = normalizeMentionAlias(picked.displayName);
    if (!norm) continue;
    const list = pickedByNorm.get(norm);
    if (list) list.push(picked.userId);
    else pickedByNorm.set(norm, [picked.userId]);
  }

  // 2. Build coworker alias set so manually typing `@Ly` or `@Dy Pro` never attaches a human.
  const coworkerAliases = new Set<string>();
  for (const cw of candidates?.coworkers ?? []) {
    const d = normalizeMentionAlias(cw.displayName);
    const def = normalizeMentionAlias(cw.defaultName);
    if (d) coworkerAliases.add(d);
    if (def) coworkerAliases.add(def);
  }
  for (const alias of pickedCoworkerAliases) {
    const norm = normalizeMentionAlias(alias);
    if (norm) coworkerAliases.add(norm);
  }

  // 3. Build single-pass longest-first matchers across picked humans, coworkers, and unambiguous humans.
  type SubmissionMatcher = {
    readonly normalized: string;
    readonly userIds: readonly string[];
  };
  const matchersByNorm = new Map<string, SubmissionMatcher>();

  for (const [norm, userIds] of pickedByNorm) {
    matchersByNorm.set(norm, { normalized: norm, userIds });
  }
  for (const alias of coworkerAliases) {
    if (!matchersByNorm.has(alias)) {
      matchersByNorm.set(alias, { normalized: alias, userIds: [] });
    }
  }

  if (candidates && candidates.humans.length > 0) {
    const humansByNorm = new Map<string, string[]>();
    for (const human of candidates.humans) {
      const label = human.displayName?.trim() ?? '';
      if (!label) continue;
      const norm = normalizeMentionAlias(label);
      const list = humansByNorm.get(norm);
      if (list) list.push(human.userId);
      else humansByNorm.set(norm, [human.userId]);
    }
    for (const [norm, userIds] of humansByNorm) {
      if (matchersByNorm.has(norm)) continue;
      if (userIds.length === 1) {
        matchersByNorm.set(norm, { normalized: norm, userIds });
      }
    }
  }

  const matchers = [...matchersByNorm.values()].sort(
    (a, b) => b.normalized.length - a.normalized.length,
  );
  if (matchers.length === 0) return ids;

  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCodePreservingOffsets(nfc);
  const lower = stripped.toLowerCase();
  let i = 0;

  while (i < stripped.length) {
    if (stripped[i] === '@' && isValidMentionStart(stripped, i)) {
      let consumedEnd = -1;
      for (const m of matchers) {
        const end = i + 1 + m.normalized.length;
        if (end <= lower.length && lower.slice(i + 1, end) === m.normalized && isValidMentionEnd(stripped, end)) {
          for (const uid of m.userIds) pushId(uid);
          consumedEnd = end;
          break;
        }
      }
      if (consumedEnd > i) {
        i = consumedEnd;
        continue;
      }
    }
    i += 1;
  }

  return ids;
}

function matchNormalizedMentionAliasAt(lower: string, start: number, normalized: string): number {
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

/**
 * Client-side coworker mention detector matching backend `detectCoworkerMentions` rules.
 * Recognizes all 4 org coworkers plus custom org display names outside markdown code spans,
 * suppressing human teammate mention spans longest-first so e.g. "@Ly Nguyễn" never triggers coworker "Ly".
 */
export function detectCoworkerMentionsClient(
  body: string,
  coworkers: readonly MessengerMentionCandidateCoworker[],
  excludedHumanNames?: ReadonlySet<string>,
): MessengerCoworkerKey[] {
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCodePreservingOffsets(nfc);
  const lower = stripped.toLowerCase();

  const candidates: Array<{ kind: 'human' | 'coworker'; key: MessengerCoworkerKey | null; normalized: string }> = [];
  const seenAlias = new Set<string>();

  if (excludedHumanNames) {
    for (const rawHuman of excludedHumanNames) {
      const norm = normalizeMentionAlias(rawHuman);
      if (norm && !seenAlias.has(norm)) {
        seenAlias.add(norm);
        candidates.push({ kind: 'human', key: null, normalized: norm });
      }
    }
  }
  for (const cw of coworkers) {
    const norm = normalizeMentionAlias(cw.displayName);
    if (norm && !seenAlias.has(norm)) {
      seenAlias.add(norm);
      candidates.push({ kind: 'coworker', key: cw.coworkerKey, normalized: norm });
    }
  }
  for (const key of MESSENGER_COWORKER_KEYS) {
    const norm = normalizeMentionAlias(COWORKER_ROSTER[key]);
    if (norm && !seenAlias.has(norm)) {
      seenAlias.add(norm);
      candidates.push({ kind: 'coworker', key, normalized: norm });
    }
  }
  candidates.sort((a, b) => b.normalized.length - a.normalized.length);

  const ordered: MessengerCoworkerKey[] = [];
  const seenKeys = new Set<MessengerCoworkerKey>();
  let i = 0;

  while (i < stripped.length) {
    if (stripped[i] === '@' && isValidMentionStart(stripped, i)) {
      let matchedEnd = -1;
      for (const candidate of candidates) {
        const end = matchNormalizedMentionAliasAt(lower, i + 1, candidate.normalized);
        if (end > i + 1 && isValidMentionEnd(stripped, end)) {
          if (candidate.kind === 'coworker' && candidate.key !== null && !seenKeys.has(candidate.key)) {
            seenKeys.add(candidate.key);
            ordered.push(candidate.key);
          }
          matchedEnd = end;
          break;
        }
      }
      if (matchedEnd > i) {
        i = matchedEnd;
        continue;
      }
    }
    i += 1;
  }

  return ordered;
}

export interface TokenizeMentionsContext {
  readonly mentionedUserIds: readonly string[];
  readonly currentUserId?: string | undefined;
  readonly memberNames: ReadonlyMap<string, string>;
  readonly coworkers?: readonly MessengerMentionCandidateCoworker[] | undefined;
  readonly gmName?: string | undefined;
}

interface PillMatcher {
  readonly kind: 'me' | 'human' | 'coworker';
  readonly normalized: string;
  readonly userId?: string | undefined;
  readonly coworkerKey?: MessengerCoworkerKey | undefined;
}

/**
 * Splits a message body into plain-text and `@mention` pill segments while preserving every character,
 * ignoring markdown code spans/fences and email addresses, and producing safe React text segments.
 */
export function tokenizeMessageMentions(
  body: string,
  context: TokenizeMentionsContext,
): MessageBodySegment[] {
  if (body.length === 0) return [];
  const nfc = body.normalize('NFC');
  const stripped = stripMarkdownCodePreservingOffsets(nfc);
  const lower = stripped.toLowerCase();
  const currentLower = context.currentUserId?.toLowerCase() ?? null;

  const matchers: PillMatcher[] = [];
  const claimedAliases = new Set<string>();

  // 1. Authoritative human mentions persisted on the message take precedence (resolving human vs coworker collisions).
  // Process currentUserId first so an `@me` pill is never masked if another mentioned teammate shares the same displayName.
  const orderedMentionIds =
    currentLower !== null
      ? [
          ...context.mentionedUserIds.filter((id) => id.toLowerCase() === currentLower),
          ...context.mentionedUserIds.filter((id) => id.toLowerCase() !== currentLower),
        ]
      : context.mentionedUserIds;

  for (const rawId of orderedMentionIds) {
    const lowerId = rawId.toLowerCase();
    const display =
      context.memberNames.get(rawId) ??
      context.memberNames.get(lowerId) ??
      null;
    if (!display) continue;
    const norm = normalizeMentionAlias(display);
    if (!norm || claimedAliases.has(norm)) continue;
    claimedAliases.add(norm);
    const isSelf = currentLower !== null && lowerId === currentLower;
    matchers.push({
      kind: isSelf ? 'me' : 'human',
      normalized: norm,
      userId: rawId,
    });
  }

  // 2. AI coworkers (org-customized display names first, then default roster names).
  const sourceCoworkers =
    context.coworkers && context.coworkers.length > 0
      ? context.coworkers
      : buildFallbackCoworkers(context.gmName);
  for (const cw of sourceCoworkers) {
    const normCustom = normalizeMentionAlias(cw.displayName);
    if (normCustom && !claimedAliases.has(normCustom)) {
      claimedAliases.add(normCustom);
      matchers.push({ kind: 'coworker', normalized: normCustom, coworkerKey: cw.coworkerKey });
    }
  }
  for (const key of MESSENGER_COWORKER_KEYS) {
    const normDefault = normalizeMentionAlias(COWORKER_ROSTER[key]);
    if (normDefault && !claimedAliases.has(normDefault)) {
      claimedAliases.add(normDefault);
      matchers.push({ kind: 'coworker', normalized: normDefault, coworkerKey: key });
    }
  }

  // Longest alias first so multi-word Vietnamese names match before shorter prefixes.
  matchers.sort((a, b) => b.normalized.length - a.normalized.length);
  if (matchers.length === 0) return [{ kind: 'text', text: nfc }];

  const segments: MessageBodySegment[] = [];
  let cursor = 0;
  let i = 0;

  while (i < stripped.length) {
    if (stripped[i] === '@' && isValidMentionStart(stripped, i)) {
      let matched: PillMatcher | null = null;
      let matchEnd = -1;
      for (const m of matchers) {
        const end = i + 1 + m.normalized.length;
        if (end <= lower.length && lower.slice(i + 1, end) === m.normalized && isValidMentionEnd(stripped, end)) {
          matched = m;
          matchEnd = end;
          break;
        }
      }
      if (matched && matchEnd > i) {
        if (i > cursor) {
          segments.push({ kind: 'text', text: nfc.slice(cursor, i) });
        }
        const tokenText = nfc.slice(i, matchEnd);
        if (matched.kind === 'me' && matched.userId) {
          segments.push({ kind: 'me', text: tokenText, userId: matched.userId });
        } else if (matched.kind === 'human') {
          segments.push({ kind: 'human', text: tokenText, userId: matched.userId });
        } else if (matched.kind === 'coworker' && matched.coworkerKey) {
          segments.push({ kind: 'coworker', text: tokenText, coworkerKey: matched.coworkerKey });
        }
        cursor = matchEnd;
        i = matchEnd;
        continue;
      }
    }
    i += 1;
  }

  if (cursor < nfc.length) {
    segments.push({ kind: 'text', text: nfc.slice(cursor) });
  }
  return segments;
}

/**
 * Detects deterministic zero-token unhired or disabled add-on coworker thread notices posted by
 * `apps/kernel/src/messenger-vy.ts` (`buildUnhiredCoworkerNoticeVi`).
 */
export function detectUnhiredCoworkerNotice(body: string): 'unhired' | 'disabled' | null {
  const norm = normalizeMentionSearchText(body);
  if (norm.includes('hien chua duoc thue cho to chuc nay')) return 'unhired';
  if (norm.includes('hien dang tam tat hoac ung dung phu trach')) return 'disabled';
  return null;
}

export type ApprovalCardRiskLevel = 'R2' | 'R3' | null;

/**
 * Extracts risk level (`R2` / `R3`) for inline Messenger approval cards without altering server policy.
 */
export function parseApprovalCardRisk(card: Pick<MessengerApprovalCardView, 'kind' | 'title'>): ApprovalCardRiskLevel {
  if (card.kind.startsWith('finance.') || card.kind.startsWith('ads.')) return 'R3';
  if (card.kind === 'kernel.messenger_coworker_action') {
    if (/\(R3\b/i.test(card.title)) return 'R3';
    if (/\(R2\b/i.test(card.title)) return 'R2';
    return 'R3';
  }
  if (/\(R3\b/i.test(card.title)) return 'R3';
  if (card.kind.startsWith('engage.') || card.kind.startsWith('crm.') || card.kind.startsWith('email.')) return 'R2';
  if (/\(R2\b/i.test(card.title)) return 'R2';
  return null;
}

/** Returns true when a kernel approval refusal requires another approver (four-eyes or ineligible). */
export function isFourEyesOrNotEligibleError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown; data?: { code?: unknown } }).code ??
    (error as { data?: { code?: unknown } }).data?.code;
  return code === 'FOUR_EYES_REQUIRED' || code === 'NOT_ELIGIBLE';
}

const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;

function stripParenthesizedSegments(input: string): string {
  let out = '';
  let depth = 0;
  for (const ch of input) {
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
      if (depth === 0) out += ' ';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function trimEdgePunctuation(token: string): string[] {
  const chars = Array.from(token);
  let start = 0;
  let end = chars.length;
  while (start < end && !ALNUM_CHAR_RE.test(chars[start]!)) start += 1;
  while (end > start && !ALNUM_CHAR_RE.test(chars[end - 1]!)) end -= 1;
  return chars.slice(start, end);
}

function extractInitialTokens(input: string): string[][] {
  return input
    .trim()
    .split(/\s+/)
    .map(trimEdgePunctuation)
    .filter((chars) => chars.length > 0);
}

/** Returns 1-2 uppercase initials for a human teammate avatar badge. */
export function humanInitials(displayName: string): string {
  const trimmed = displayName.normalize('NFC').trim();
  if (trimmed.length === 0) return '?';
  const strippedTokens = extractInitialTokens(stripParenthesizedSegments(trimmed));
  const tokens = strippedTokens.length > 0 ? strippedTokens : extractInitialTokens(trimmed);
  if (tokens.length === 0) return '?';
  if (tokens.length === 1) {
    return tokens[0]!.slice(0, 2).join('').toUpperCase();
  }
  return `${tokens[0]![0] ?? ''}${tokens[tokens.length - 1]![0] ?? ''}`.toUpperCase();
}

/** Returns a concise 1-2 char initial for an AI coworker avatar badge. */
export function coworkerInitial(displayName: string, key: MessengerCoworkerKey): string {
  const clean = displayName.trim();
  if (clean.length > 0) return clean.slice(0, 2);
  return COWORKER_ROSTER[key].slice(0, 2);
}

/** Semantic OKLCH token classes for each AI coworker's avatar badge (Light & Dark mode safe). */
export function coworkerAvatarTone(key: MessengerCoworkerKey): string {
  switch (key) {
    case 'gm':
      return 'border-brand-spark/40 bg-brand-spark/15 text-foreground';
    case 'finance':
      return 'border-proposal/40 bg-proposal/15 text-proposal';
    case 'marketing':
      return 'border-primary/40 bg-primary/15 text-primary';
    case 'sales':
      return 'border-success/40 bg-success/15 text-success';
  }
}
