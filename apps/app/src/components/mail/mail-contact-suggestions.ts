// SPDX-License-Identifier: AGPL-3.0-only
// Pure contact autocomplete helpers for Ludy Mail To/Cc/Bcc composer fields (#13801).
// Merges org members, CRM contacts, and recent thread participants with diacritic-insensitive matching,
// deduplication by lowercase email, and deterministic ranking.
import { isValidEmailAddress, normalizeEmailAddress } from './mail-utils.ts';

export type MailContactSuggestionSource = 'member' | 'crm' | 'recent';

export interface MailContactSuggestion {
  email: string;
  name?: string | null | undefined;
  source: MailContactSuggestionSource;
}

const SOURCE_RANK: Record<MailContactSuggestionSource, number> = {
  member: 0,
  crm: 1,
  recent: 2,
};

export const MAIL_CONTACT_SOURCE_LABELS: Record<MailContactSuggestionSource, string> = {
  member: 'Nội bộ',
  crm: 'CRM',
  recent: 'Gần đây',
};

function foldSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

/**
 * Extracts the active token being typed in a comma/semicolon-separated recipient input.
 */
export function extractActiveRecipientToken(rawInput: string): string {
  const lastComma = rawInput.lastIndexOf(',');
  const lastSemi = rawInput.lastIndexOf(';');
  const splitIdx = Math.max(lastComma, lastSemi);
  return (splitIdx >= 0 ? rawInput.slice(splitIdx + 1) : rawInput).trim();
}

/**
 * Splits a comma/semicolon-separated recipient input into its leading committed prefix and active trailing token.
 */
export function splitRecipientInputPrefix(rawInput: string): { prefix: string; token: string } {
  const lastComma = rawInput.lastIndexOf(',');
  const lastSemi = rawInput.lastIndexOf(';');
  const splitIdx = Math.max(lastComma, lastSemi);
  if (splitIdx < 0) return { prefix: '', token: rawInput.trim() };
  return {
    prefix: rawInput.slice(0, splitIdx).trim(),
    token: rawInput.slice(splitIdx + 1).trim(),
  };
}

/**
 * Builds a deduplicated, priority-ordered list of recipient suggestions from org members,
 * CRM contacts, and recent thread participants.
 */
export function buildMailContactSuggestions(input: {
  members?: ReadonlyArray<{ email: string; displayName?: string | null | undefined }> | undefined;
  crmContacts?: ReadonlyArray<{ email?: string | null | undefined; name?: string | null | undefined }> | undefined;
  recentParticipants?: ReadonlyArray<{ address: string; name?: string | null | undefined }> | undefined;
  limit?: number | undefined;
}): MailContactSuggestion[] {
  const limit = Math.max(1, input.limit ?? 500);
  const byEmail = new Map<string, MailContactSuggestion>();

  const register = (rawEmail: string | null | undefined, rawName: string | null | undefined, source: MailContactSuggestionSource) => {
    if (!rawEmail) return;
    if (!isValidEmailAddress(rawEmail)) return;
    const email = normalizeEmailAddress(rawEmail);
    const name = rawName?.trim() || null;
    const existing = byEmail.get(email);
    if (!existing) {
      if (byEmail.size >= limit) return;
      byEmail.set(email, { email, name, source });
      return;
    }
    const betterName = existing.name?.trim() ? existing.name : name;
    const betterSource = SOURCE_RANK[source] < SOURCE_RANK[existing.source] ? source : existing.source;
    byEmail.set(email, { email, name: betterName, source: betterSource });
  };

  for (const m of input.members ?? []) {
    register(m.email, m.displayName, 'member');
  }
  for (const c of input.crmContacts ?? []) {
    register(c.email, c.name, 'crm');
  }
  for (const p of input.recentParticipants ?? []) {
    register(p.address, p.name, 'recent');
  }

  return [...byEmail.values()];
}

/**
 * Adds the contacts found on the server to the ones already loaded. On the same email a member or loaded contact wins,
 * and a recent sender takes the CRM name, so typing that name finds them.
 */
export function mergeMailContactSuggestions(
  loaded: readonly MailContactSuggestion[],
  found: readonly MailContactSuggestion[],
): readonly MailContactSuggestion[] {
  if (found.length === 0) return loaded;
  const foundByEmail = new Map(found.map((item) => [item.email, item]));
  const merged = loaded.map((item) => {
    const match = foundByEmail.get(item.email);
    foundByEmail.delete(item.email);
    return match && item.source === 'recent' ? { ...match, name: match.name || item.name } : item;
  });
  return [...merged, ...foundByEmail.values()];
}

const wordsOf = (folded: string) => folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * Filters and ranks contact suggestions for the active To/Cc/Bcc query.
 * Excludes any email already present in the composer recipient chips.
 */
export function filterMailContactSuggestions(
  suggestions: readonly MailContactSuggestion[],
  rawInput: string,
  excludeEmails: readonly string[] = [],
  maxResults = 8,
): MailContactSuggestion[] {
  const token = extractActiveRecipientToken(rawInput);
  if (!token) return [];
  const foldedQuery = foldSearchText(token);
  if (!foldedQuery) return [];

  const queryWords = wordsOf(foldedQuery);
  const excluded = new Set(excludeEmails.map((addr) => normalizeEmailAddress(addr)));
  const matches: Array<{ item: MailContactSuggestion; rank: number; nameKey: string }> = [];

  for (const item of suggestions) {
    if (excluded.has(item.email)) continue;
    const foldedEmail = foldSearchText(item.email);
    const foldedName = item.name ? foldSearchText(item.name) : '';

    const emailPrefix = foldedEmail.startsWith(foldedQuery);
    const namePrefix = foldedName.length > 0 && foldedName.startsWith(foldedQuery);
    const emailIncludes = foldedEmail.includes(foldedQuery);
    const nameIncludes = foldedName.length > 0 && foldedName.includes(foldedQuery);

    if (!emailIncludes && !nameIncludes) {
      // "nguyen an" finds "Nguyễn Văn An": every typed word starts a word of the name or the email.
      const words = [...wordsOf(foldedName), ...wordsOf(foldedEmail)];
      if (queryWords.length < 2 || !queryWords.every((q) => words.some((w) => w.startsWith(q)))) continue;
    }

    const matchRank = emailPrefix || namePrefix ? 0 : 1;
    const rank = matchRank * 10 + SOURCE_RANK[item.source];
    matches.push({ item, rank, nameKey: foldedName || foldedEmail });
  }

  matches.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.nameKey.localeCompare(b.nameKey);
  });

  return matches.slice(0, Math.max(1, maxResults)).map((entry) => entry.item);
}
