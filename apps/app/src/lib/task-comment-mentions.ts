// SPDX-License-Identifier: AGPL-3.0-only
// Pure @mention autocomplete and parsing helpers for TaskCommentComposer (#13813).
// Zero React imports so it is directly unit tested and reusable across web composers.
import { TASK_COMMENT_MENTIONS_MAX } from '@ludy/kernel-contract';

export interface MentionCandidate {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface ActiveMentionRange {
  /** Inclusive index of the leading '@' character. */
  start: number;
  /** Exclusive end index (the current caret position). */
  end: number;
  /** Search query immediately after '@' up to the caret. */
  query: string;
}

const MENTION_BOUNDARY_RE = /[\p{L}\p{N}._-]/u;
const MENTION_QUERY_MAX = 40;

/** Lowercases and strips Vietnamese diacritics (including đ/Đ) for forgiving @mention filtering. */
export function normalizeMentionSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

export function mentionCandidateLabel(member: MentionCandidate): string {
  const display = member.displayName?.trim();
  return display && display.length > 0 ? display : member.email.trim();
}

/**
 * Finds the active `@query` mention token ending at `caret`, if any.
 * Requires '@' at start-of-string or immediately after whitespace/opening punctuation.
 */
export function findActiveMentionRange(text: string, caret: number): ActiveMentionRange | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const beforeCaret = text.slice(0, safeCaret);
  const atIndex = beforeCaret.lastIndexOf('@');
  if (atIndex < 0) return null;

  if (atIndex > 0) {
    const prev = beforeCaret[atIndex - 1] ?? '';
    if (MENTION_BOUNDARY_RE.test(prev)) return null;
  }

  const query = beforeCaret.slice(atIndex + 1);
  if (query.length > MENTION_QUERY_MAX) return null;
  if (/[\s@]/.test(query)) return null;

  return { start: atIndex, end: safeCaret, query };
}

/** Filters org/project members against an @mention query using Vietnamese diacritic-insensitive matching. */
export function filterMentionCandidates<T extends MentionCandidate>(
  members: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const needle = normalizeMentionSearch(query);
  const out: T[] = [];
  for (const member of members) {
    if (out.length >= limit) break;
    if (!needle) {
      out.push(member);
      continue;
    }
    const label = normalizeMentionSearch(mentionCandidateLabel(member));
    const email = normalizeMentionSearch(member.email);
    if (label.includes(needle) || email.includes(needle)) {
      out.push(member);
    }
  }
  return out;
}

/** Replaces the active `@query` range with `@<displayName> ` and returns the updated text and caret. */
export function insertMentionAtRange(
  text: string,
  range: Pick<ActiveMentionRange, 'start' | 'end'>,
  displayName: string,
): { nextText: string; nextCaret: number } {
  const token = `@${displayName.trim()} `;
  const prefix = text.slice(0, range.start);
  const suffix = text.slice(range.end);
  // Avoid double spaces when the character right after the caret is already whitespace.
  const cleanToken = suffix.length > 0 && /^\s/.test(suffix) ? token.trimEnd() : token;
  const nextText = `${prefix}${cleanToken}${suffix}`;
  return {
    nextText,
    nextCaret: prefix.length + cleanToken.length,
  };
}

/**
 * Returns deduped user IDs whose inserted `@name` still appears in `body` (capped at TASK_COMMENT_MENTIONS_MAX),
 * so removing `@Name` from the draft prevents accidental notifications.
 */
export function pruneMentionedUserIds(
  body: string,
  selected: ReadonlyMap<string, string>,
): string[] {
  if (!body || selected.size === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [userId, label] of selected.entries()) {
    if (seen.has(userId)) continue;
    const needle = `@${label.trim()}`;
    if (needle.length > 1 && body.includes(needle)) {
      seen.add(userId);
      out.push(userId);
      if (out.length >= TASK_COMMENT_MENTIONS_MAX) break;
    }
  }
  return out;
}

/** Resolves mention display labels for highlighting in posted task comments. */
export function resolveMentionDisplayNames(
  mentionedUserIds: readonly string[] | undefined,
  members: readonly MentionCandidate[],
): string[] {
  if (!mentionedUserIds || mentionedUserIds.length === 0) return [];
  const byId = new Map(members.map((m) => [m.userId, mentionCandidateLabel(m)]));
  const names: string[] = [];
  for (const uid of mentionedUserIds) {
    const label = byId.get(uid);
    if (label) names.push(label);
  }
  return names;
}
