// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for pre-call contact facts, HR PDPL attach filtering,
// minutes eSign internal signer readiness, owner deletion pagination/visibility filtering,
// and safe clipboard copy with fallback (#9883). Zero extra RPCs; 100% usable with AI off.
import { z } from 'zod';
import { SIGN_MAX_SIGNERS, type MeetingOwnerListItem } from '@ludy/kernel-contract';
import { foldWord } from './search-fold.ts';

export const CONTACT_BRIEF_DRAFT_MAX_CHARS = 8000;
const CONTACT_BRIEF_NEAR_LIMIT_RATIO = 0.9;
const zValidEmail = z.email().max(254);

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

/** Counts Unicode code points (matching server and draft truncation behavior for Vietnamese text). */
export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/** Computes live character budget metadata for the pre-call contact brief draft textarea. */
export function getContactBriefCharBudget(
  text: string,
  maxChars: number = CONTACT_BRIEF_DRAFT_MAX_CHARS,
): ContactBriefCharBudget {
  const safeMax = Math.max(1, Math.floor(maxChars));
  const used = countCodePoints(text);
  return {
    used,
    max: safeMax,
    remaining: Math.max(0, safeMax - used),
    nearLimit: used >= Math.floor(safeMax * CONTACT_BRIEF_NEAR_LIMIT_RATIO),
    atLimit: used >= safeMax,
  };
}

/**
 * Resolves the deterministic plain-text brief for 1-click Copy Brief (AI-off safe).
 * Prefers a non-empty user draft when present; otherwise copies the freshly built contact brief.
 */
export function buildContactBriefCopyText(draftText: string, builtBrief: string): string {
  const trimmedDraft = draftText.trim();
  if (trimmedDraft !== '') return trimmedDraft;
  return builtBrief.trim();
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
  const tokens = query
    .trim()
    .split(/\s+/)
    .map(foldWord)
    .filter((token) => token !== '');
  if (tokens.length === 0) return [...targets];
  return targets.filter((target) => {
    const haystack = foldWord(`${target.label} ${target.name}`);
    return tokens.every((token) => haystack.includes(token));
  });
}

function normalizeSignerEmail(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  return trimmed && zValidEmail.safeParse(trimmed).success ? trimmed : null;
}

/**
 * Deterministically summarizes internal signers (recorder + unique readers) from already-loaded
 * meeting and org-member metadata, matching `resolveMeetingMinutesSigners` without extra RPCs.
 */
export function summarizeInternalMeetingSigners(
  source: InternalSignerSourceLike,
  maxSigners: number = SIGN_MAX_SIGNERS,
): InternalSignerReadiness {
  const limit = Math.max(0, Math.floor(maxSigners));
  const membersByUserId = new Map<string, InternalSignerMemberLike>();
  for (const member of source.orgMembers) {
    if (!membersByUserId.has(member.userId)) {
      membersByUserId.set(member.userId, member);
    }
  }
  const seenUsers = new Set<string>();
  const seenEmails = new Set<string>();
  const orderedUserIds = [
    source.meeting.recorderUserId,
    ...source.meeting.readers.filter((id) => id !== source.meeting.recorderUserId),
  ];

  let total = 0;
  let withEmail = 0;
  let linkOnly = 0;
  let capped = false;

  for (const userId of orderedUserIds) {
    if (!userId || seenUsers.has(userId)) continue;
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
  if (filter === 'all') return [...items];
  return items.filter((item) => item.visibility === filter);
}

/** Counts visibility buckets on the already-loaded owner deletion page (metadata only). */
export function countOwnerDeletionVisibility(
  items: readonly Pick<MeetingOwnerListItem, 'visibility'>[],
): OwnerDeletionVisibilityCounts {
  let attendees = 0;
  let org = 0;
  for (const item of items) {
    if (item.visibility === 'attendees') attendees += 1;
    else if (item.visibility === 'org') org += 1;
  }
  return { all: items.length, attendees, org };
}

/** 1-based page number from the owner deletion cursor stack. */
export function getOwnerDeletionPageNumber(pages: readonly unknown[]): number {
  return pages.length + 1;
}

/** Moves back one page in the owner deletion cursor stack without mutating the input array. */
export function popOwnerDeletionPage<T>(pages: readonly T[]): T[] {
  return pages.length > 0 ? pages.slice(0, -1) : [];
}

/** True when a non-first page has been emptied (for example after deleting its last row). */
export function isOwnerDeletionEmptiedLaterPage(pages: readonly unknown[], itemCount: number): boolean {
  return pages.length > 0 && itemCount === 0;
}

/**
 * Legacy `document.execCommand('copy')` fallback when `navigator.clipboard` is unavailable or denied.
 * Always removes any temporary off-screen textarea in `finally`.
 */
export function execPlainTextCopyFallback(text: string): boolean {
  if (text === '' || typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  if (typeof document.createElement !== 'function' || !document.body) {
    return false;
  }
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.readOnly = true;
  if (temp.style) {
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    temp.style.pointerEvents = 'none';
  }
  document.body.appendChild(temp);
  try {
    temp.focus?.({ preventScroll: true });
    temp.select?.();
    temp.setSelectionRange?.(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (typeof temp.remove === 'function') {
      temp.remove();
    } else {
      temp.parentNode?.removeChild(temp);
    }
  }
}

/** Copies plain text to the clipboard, falling back safely to `execCommand('copy')`. */
export async function copyPlainText(text: string): Promise<boolean> {
  if (text === '') return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback when clipboard permission is blocked.
    }
  }
  return execPlainTextCopyFallback(text);
}
