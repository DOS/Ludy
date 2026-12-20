// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for pre-call contact facts, HR PDPL attach filtering,
// minutes eSign internal signer readiness, owner deletion pagination/visibility filtering,
// and safe clipboard copy with fallback (#9883). Zero extra RPCs; 100% usable with AI off.
import { z } from 'zod';
import { SIGN_MAX_SIGNERS, type MeetingOwnerListItem } from '@ludy/kernel-contract';
import { foldWord } from './search-fold.ts';

export const CONTACT_BRIEF_DRAFT_MAX_CHARS = 8000;
const CONTACT_BRIEF_NEAR_LIMIT_RATIO = 0.9;
const HR_ATTACH_SEARCH_MAX_TOKENS = 24;
const zValidEmail = z.email().max(254);

const FORMAT_CHAR_RE = /\p{Cf}/u;

type FocusableLike = {
  focus?: (options?: { preventScroll?: boolean }) => void;
  isConnected?: boolean;
};

function stripLoneSurrogates(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined || (code >= 0xd800 && code <= 0xdfff)) continue;
    out += ch;
  }
  return out;
}

function isStrippedInvisibleOrControl(code: number, ch: string, preserveMultiline: boolean): boolean {
  if (code >= 0x20 && code <= 0x7e) return false;
  if (preserveMultiline && (code === 0x0a || code === 0x09)) return false;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return FORMAT_CHAR_RE.test(ch);
}

function sanitizeInvisibleAndSurrogates(raw: unknown, preserveMultiline = false): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const normalizedBreaks = preserveMultiline
    ? raw.replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    : raw.replace(/\r\n?|\n|\t|\u0085|\u2028|\u2029/g, ' ');
  let out = '';
  for (const ch of normalizedBreaks) {
    const code = ch.codePointAt(0);
    if (code === undefined || isStrippedInvisibleOrControl(code, ch, preserveMultiline)) continue;
    out += ch;
  }
  return out.normalize('NFC');
}

/** Normalizes a signer userId for case-insensitive, invisible-safe lookup and deduplication. */
export function normalizeSignerUserId(raw: unknown): string {
  return sanitizeInvisibleAndSurrogates(raw, false).trim().toLowerCase();
}

export interface ContactBriefCharBudget {
  used: number;
  max: number;
  remaining: number;
  nearLimit: boolean;
  atLimit: boolean;
}

export interface HrAttachTargetOption {
  id: string;
  label: string;
  name: string;
}

export interface InternalSignerMemberLike {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface InternalSignerSourceLike {
  meeting: {
    recorderUserId: string;
    readers: readonly string[];
  };
  orgMembers: readonly InternalSignerMemberLike[];
}

export interface InternalSignerReadiness {
  total: number;
  withEmail: number;
  linkOnly: number;
  capped: boolean;
}

export const OWNER_DELETION_VISIBILITY_FILTERS = ['all', 'attendees', 'org'] as const;
export type OwnerDeletionVisibilityFilter = (typeof OWNER_DELETION_VISIBILITY_FILTERS)[number];

export interface OwnerDeletionVisibilityCounts {
  all: number;
  attendees: number;
  org: number;
}

/**
 * Counts NFC Unicode code points after stripping lone UTF-16 surrogates (matching server draft
 * length validation over raw textarea input, including newlines and any typed format characters).
 */
export function countCodePoints(text: string): number {
  if (typeof text !== 'string' || text === '') return 0;
  const normalized = stripLoneSurrogates(text).normalize('NFC');
  let count = 0;
  for (const _ of normalized) {
    count += 1;
  }
  return count;
}

/** Computes live character budget metadata for the pre-call contact brief draft textarea. */
export function getContactBriefCharBudget(
  text: string,
  maxChars: number = CONTACT_BRIEF_DRAFT_MAX_CHARS,
): ContactBriefCharBudget {
  const validMax =
    typeof maxChars === 'number' && Number.isFinite(maxChars)
      ? maxChars
      : CONTACT_BRIEF_DRAFT_MAX_CHARS;
  const safeMax = Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(validMax)));
  const used = countCodePoints(text);
  const nearThreshold = Math.max(1, Math.floor(safeMax * CONTACT_BRIEF_NEAR_LIMIT_RATIO));
  return {
    used,
    max: safeMax,
    remaining: Math.max(0, safeMax - used),
    nearLimit: used >= nearThreshold,
    atLimit: used >= safeMax,
  };
}

/**
 * Resolves the deterministic plain-text brief for 1-click Copy Brief (AI-off safe).
 * Prefers a non-empty user draft when present; otherwise copies the freshly built contact brief.
 */
export function buildContactBriefCopyText(draftText: string, builtBrief: string): string {
  const cleanedDraft = sanitizeInvisibleAndSurrogates(draftText, true).trim();
  if (cleanedDraft !== '') return cleanedDraft;
  return sanitizeInvisibleAndSurrogates(builtBrief, true).trim();
}

/** True when the keyboard event is Ctrl+Enter or Cmd+Enter (without Alt). */
export function isSaveShortcutKey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>,
): boolean {
  return event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey;
}

/** Safely reads the org's installed module list without throwing if config is not initialized. */
export function readInstalledModulesSafe(reader: () => readonly string[]): string[] {
  try {
    const result = reader();
    return Array.isArray(result) ? [...result] : [];
  } catch {
    return [];
  }
}

/**
 * Diacritic-insensitive search filter for HR candidate/employee target options.
 * Reuses `foldWord` from `search-fold.ts` so Vietnamese accents and `đ`/`Đ` fold consistently.
 */
export function filterHrAttachTargets<T extends HrAttachTargetOption>(
  targets: readonly T[],
  query: string,
): T[] {
  if (!Array.isArray(targets)) return [];
  const validTargets = targets.filter((target): target is T => Boolean(target) && typeof target === 'object');
  const cleanedQuery = sanitizeInvisibleAndSurrogates(query, false).trim();
  if (cleanedQuery === '') return validTargets;
  const seenTokens = new Set<string>();
  const tokens: string[] = [];
  for (const part of cleanedQuery.split(/\s+/)) {
    const folded = foldWord(part);
    if (folded === '' || seenTokens.has(folded)) continue;
    seenTokens.add(folded);
    tokens.push(folded);
    if (tokens.length >= HR_ATTACH_SEARCH_MAX_TOKENS) break;
  }
  if (tokens.length === 0) return validTargets;
  return validTargets.filter((target) => {
    const haystack = foldWord(
      `${sanitizeInvisibleAndSurrogates(target.label, false)} ${sanitizeInvisibleAndSurrogates(target.name, false)}`,
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Normalizes and validates a signer email after stripping invisible/bidi/control characters. */
export function normalizeSignerEmail(raw: string | null | undefined): string | null {
  const trimmed = sanitizeInvisibleAndSurrogates(raw, false).trim().toLowerCase();
  return trimmed !== '' && zValidEmail.safeParse(trimmed).success ? trimmed : null;
}

/**
 * Deterministically summarizes internal signers (recorder + unique readers) from already-loaded
 * meeting and org-member metadata, matching `resolveMeetingMinutesSigners` without extra RPCs.
 */
export function summarizeInternalMeetingSigners(
  source: InternalSignerSourceLike,
  maxSigners: number = SIGN_MAX_SIGNERS,
): InternalSignerReadiness {
  const validMax =
    typeof maxSigners === 'number' && Number.isFinite(maxSigners) ? maxSigners : SIGN_MAX_SIGNERS;
  const limit = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(validMax)));

  const orgMembers = Array.isArray(source?.orgMembers) ? source.orgMembers : [];
  const membersByUserId = new Map<string, InternalSignerMemberLike>();
  for (const member of orgMembers) {
    if (!member || typeof member !== 'object') continue;
    const key = normalizeSignerUserId(member.userId);
    if (key !== '' && !membersByUserId.has(key)) {
      membersByUserId.set(key, member);
    }
  }

  const seenUsers = new Set<string>();
  const seenEmails = new Set<string>();
  const recorderId = normalizeSignerUserId(source?.meeting?.recorderUserId);
  const rawReaders = Array.isArray(source?.meeting?.readers) ? source.meeting.readers : [];
  const orderedUserIds: string[] = [];
  if (recorderId !== '') orderedUserIds.push(recorderId);
  for (const readerId of rawReaders) {
    const normalizedReader = normalizeSignerUserId(readerId);
    if (normalizedReader !== '' && normalizedReader !== recorderId) {
      orderedUserIds.push(normalizedReader);
    }
  }

  let total = 0;
  let withEmail = 0;
  let linkOnly = 0;
  let capped = false;

  for (const userId of orderedUserIds) {
    if (seenUsers.has(userId)) continue;
    seenUsers.add(userId);
    const member = membersByUserId.get(userId);
    const email = normalizeSignerEmail(member?.email ?? null);
    if (email && seenEmails.has(email)) continue;
    if (email) seenEmails.add(email);

    if (total >= limit) {
      capped = true;
      break;
    }

    total += 1;
    if (email) {
      withEmail += 1;
    } else {
      linkOnly += 1;
    }
  }

  return { total, withEmail, linkOnly, capped };
}

/** Metadata-only visibility filter over the already-loaded owner deletion page (zero extra RPCs). */
export function filterOwnerDeletionItems<T extends Pick<MeetingOwnerListItem, 'visibility'>>(
  items: readonly T[],
  filter: OwnerDeletionVisibilityFilter,
): T[] {
  if (!Array.isArray(items)) return [];
  if (filter === 'all') return items.filter((item): item is T => Boolean(item) && typeof item === 'object');
  return items.filter((item): item is T => Boolean(item) && typeof item === 'object' && item.visibility === filter);
}

/** Counts visibility buckets on the already-loaded owner deletion page (metadata only). */
export function countOwnerDeletionVisibility(
  items: readonly Pick<MeetingOwnerListItem, 'visibility'>[],
): OwnerDeletionVisibilityCounts {
  if (!Array.isArray(items)) return { all: 0, attendees: 0, org: 0 };
  let all = 0;
  let attendees = 0;
  let org = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    all += 1;
    if (item.visibility === 'attendees') attendees += 1;
    else if (item.visibility === 'org') org += 1;
  }
  return { all, attendees, org };
}

/** 1-based page number from the owner deletion cursor stack. */
export function getOwnerDeletionPageNumber(pages: readonly unknown[]): number {
  return Array.isArray(pages) ? pages.length + 1 : 1;
}

/** Moves back one page in the owner deletion cursor stack without mutating the input array. */
export function popOwnerDeletionPage<T>(pages: readonly T[]): T[] {
  return Array.isArray(pages) && pages.length > 0 ? pages.slice(0, -1) : [];
}

/** True when a non-first page has been emptied (for example after deleting its last row). */
export function isOwnerDeletionEmptiedLaterPage(pages: readonly unknown[], itemCount: number): boolean {
  return (
    Array.isArray(pages) &&
    pages.length > 0 &&
    typeof itemCount === 'number' &&
    Number.isFinite(itemCount) &&
    itemCount <= 0
  );
}

/**
 * Legacy `document.execCommand('copy')` fallback when `navigator.clipboard` is unavailable or denied.
 * Always removes any temporary off-screen textarea and restores keyboard focus in `finally`.
 */
export function execPlainTextCopyFallback(text: string): boolean {
  const clean = sanitizeInvisibleAndSurrogates(text, true);
  if (clean.trim() === '' || typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  if (typeof document.createElement !== 'function' || !document.body) {
    return false;
  }
  const previousFocus = (document.activeElement ?? null) as FocusableLike | null;
  const temp = document.createElement('textarea');
  temp.value = clean;
  temp.readOnly = true;
  if (temp.style) {
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    temp.style.pointerEvents = 'none';
  }
  try {
    document.body.appendChild(temp);
    temp.focus?.({ preventScroll: true });
    temp.select?.();
    temp.setSelectionRange?.(0, clean.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (typeof temp.remove === 'function') {
      temp.remove();
    } else {
      temp.parentNode?.removeChild(temp);
    }
    if (
      previousFocus &&
      previousFocus !== (temp as unknown as FocusableLike) &&
      typeof previousFocus.focus === 'function' &&
      previousFocus.isConnected !== false
    ) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors if the element became unfocusable.
      }
    }
  }
}

/** Copies plain text to the clipboard, falling back safely to `execCommand('copy')`. */
export async function copyPlainText(text: string): Promise<boolean> {
  const clean = sanitizeInvisibleAndSurrogates(text, true);
  if (clean.trim() === '') return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(clean);
      return true;
    } catch {
      // Fall through to execCommand fallback when clipboard permission is blocked.
    }
  }
  return execPlainTextCopyFallback(clean);
}
