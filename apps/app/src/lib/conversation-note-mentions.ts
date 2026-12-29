// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Front-style @mention autocomplete in internal conversation notes (#12218).
import { CONVERSATION_NOTE_MENTIONS_MAX } from '@ludy/kernel-contract';

export interface MentionRange {
  start: number;
  end: number;
  query: string;
}

export interface MentionMemberLike {
  userId: string;
  displayName: string | null;
  email: string;
}

export function foldForSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

/**
 * Finds an active `@query` mention token immediately preceding the textarea cursor.
 * Returns null if `@` is not preceded by start-of-string or whitespace, or if whitespace appears after `@`.
 */
export function findActiveMentionQuery(text: string, cursor: number): MentionRange | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1] ?? '')) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query) || query.length > 60) return null;
  return { start: at, end: safeCursor, query };
}

/** Filters org members by Vietnamese-diacritic-insensitive substring on displayName or email. */
export function filterMentionMembers<T extends MentionMemberLike>(
  members: readonly T[],
  query: string,
  excludeUserId?: string | null,
  limit = 8,
): T[] {
  const needle = foldForSearch(query.trim());
  const out: T[] = [];
  for (const member of members) {
    if (excludeUserId && member.userId === excludeUserId) continue;
    const label = member.displayName ?? member.email;
    if (needle === '' || foldForSearch(label).includes(needle) || foldForSearch(member.email).includes(needle)) {
      out.push(member);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** Replaces the active `@query` range with `@<Name> ` and returns the updated text and cursor position. */
export function insertMentionToken(
  text: string,
  range: MentionRange,
  member: Pick<MentionMemberLike, 'displayName' | 'email'>,
): { nextText: string; nextCursor: number } {
  const label = (member.displayName?.trim() || member.email).replace(/\s+/g, ' ');
  const token = `@${label} `;
  const nextText = `${text.slice(0, range.start)}${token}${text.slice(range.end)}`;
  return { nextText, nextCursor: range.start + token.length };
}

/** Appends a unique mentioned userId while respecting the bounded max cap. */
export function addMentionedUserId(
  current: readonly string[],
  userId: string,
  max: number = CONVERSATION_NOTE_MENTIONS_MAX,
): string[] {
  if (current.includes(userId)) return [...current];
  if (current.length >= max) return [...current];
  return [...current, userId];
}
