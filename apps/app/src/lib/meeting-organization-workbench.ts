// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Meeting Organization, Labels, Context Links & Template/Title Suggestions Workbench (#9874):
// normalized duplicate-label checking, VN SME quick-label presets filtered by remaining capacity,
// capped bulk label-accept planning, cross-party deal deduplication, already-linked party/deal/suggestion filtering,
// UUID-scrubbed plain-text linked-context and title copy formatters, and clipboard copy with execCommand fallback.
import {
  MEETING_LABELS_MAX,
  cleanLabelText,
  labelKey,
  labelProblem,
  type MeetingLink,
  type MeetingLinkSuggested,
} from '@ludy/kernel-contract';
import { scrubIds } from './meeting-series-workbench.ts';
import { copyText, type CopyEnv } from './minutes-link.ts';

/** Deterministic AI-off quick-label presets for Vietnamese SMEs and English workspaces. */
export const VN_SME_QUICK_LABEL_PRESETS = {
  vi: ['Họp tuần', 'Khách hàng', 'Báo giá', 'Dự án', 'Nội bộ', 'Nhà cung cấp'],
  en: ['Weekly sync', 'Customer', 'Quote', 'Project', 'Internal', 'Supplier'],
} as const;

export interface BulkLabelAcceptPlan {
  toAdd: string[];
  skippedDuplicate: number;
  skippedCapacity: number;
  remaining: number;
}

export interface MarkedParty<T extends { id: string }> {
  party: T;
  alreadyLinked: boolean;
}

export interface FilteredLinkSuggestions {
  parties: MeetingLinkSuggested['parties'];
  deals: MeetingLinkSuggested['deals'];
}

export interface LinkedContextSummaryItem {
  kindLabel: string;
  displayName: string;
}

/** Picks the deterministic quick-label preset list matching the active UI locale. */
export function quickLabelPresetsForLocale(locale: string): readonly string[] {
  return locale.toLowerCase().startsWith('vi') ? VN_SME_QUICK_LABEL_PRESETS.vi : VN_SME_QUICK_LABEL_PRESETS.en;
}

/** Returns remaining label slots for a meeting, clamped to >= 0. */
export function remainingMeetingLabelSlots(existingCount: number, max: number = MEETING_LABELS_MAX): number {
  return Math.max(0, max - Math.max(0, existingCount));
}

/**
 * Checks whether `candidate` matches any existing label after the same NFC/whitespace/lowercase normalization
 * (`labelKey`) used by the kernel unique index.
 */
export function hasDuplicateMeetingLabel(existingLabels: readonly string[], candidate: string): boolean {
  const key = labelKey(candidate);
  if (key === '') return false;
  return existingLabels.some((existing) => labelKey(existing) === key);
}

/**
 * Returns valid, unique quick-label presets not already attached to the meeting, or an empty list when the meeting
 * is already at its label capacity.
 */
export function availableQuickLabelPresets(
  existingLabels: readonly string[],
  presets: readonly string[],
  max: number = MEETING_LABELS_MAX,
): string[] {
  if (remainingMeetingLabelSlots(existingLabels.length, max) <= 0) return [];
  const seen = new Set(existingLabels.map(labelKey));
  const out: string[] = [];
  for (const raw of presets) {
    const clean = cleanLabelText(raw);
    if (labelProblem(clean) !== null) continue;
    const key = labelKey(clean);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Plans a bulk accept of suggested labels: deduplicates against existing labels and within the batch, skips invalid
 * text, and caps accepted items to the remaining `MEETING_LABELS_MAX` capacity.
 */
export function planBulkLabelAccept(
  existingLabels: readonly string[],
  suggestions: readonly string[],
  max: number = MEETING_LABELS_MAX,
): BulkLabelAcceptPlan {
  const remaining = remainingMeetingLabelSlots(existingLabels.length, max);
  const seen = new Set(existingLabels.map(labelKey));
  const toAdd: string[] = [];
  let skippedDuplicate = 0;
  let skippedCapacity = 0;

  for (const raw of suggestions) {
    const clean = cleanLabelText(raw);
    if (labelProblem(clean) !== null) continue;
    const key = labelKey(clean);
    if (key === '') continue;
    if (seen.has(key)) {
      skippedDuplicate += 1;
      continue;
    }
    if (toAdd.length >= remaining) {
      skippedCapacity += 1;
      continue;
    }
    seen.add(key);
    toAdd.push(clean);
  }

  return { toAdd, skippedDuplicate, skippedCapacity, remaining };
}

/** Deduplicates deals by `deal.id` across multiple linked contacts, preserving first-seen order. */
export function dedupeDealsById<T extends { id: string }>(deals: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const deal of deals) {
    if (seen.has(deal.id)) continue;
    seen.add(deal.id);
    out.push(deal);
  }
  return out;
}

/** Deduplicates deals by `id` and excludes any deal already linked to the meeting. */
export function filterUnlinkedDeals<T extends { id: string }>(
  deals: readonly T[],
  linkedDealIds: ReadonlySet<string>,
): T[] {
  return dedupeDealsById(deals).filter((deal) => !linkedDealIds.has(deal.id));
}

/** Deduplicates contact search hits and annotates each row with whether it is already linked to the meeting. */
export function markLinkedParties<T extends { id: string }>(
  parties: readonly T[],
  linkedPartyIds: ReadonlySet<string>,
): Array<MarkedParty<T>> {
  const seen = new Set<string>();
  const out: Array<MarkedParty<T>> = [];
  for (const party of parties) {
    if (seen.has(party.id)) continue;
    seen.add(party.id);
    out.push({ party, alreadyLinked: linkedPartyIds.has(party.id) });
  }
  return out;
}

/**
 * Filters suggested contact and deal links against current meeting links so already-linked contacts and deals
 * disappear immediately during query revalidation (a meeting links at most one deal).
 */
export function filterUnlinkedSuggestions(
  suggested: Pick<MeetingLinkSuggested, 'parties' | 'deals'> | undefined,
  links: readonly Pick<MeetingLink, 'kind' | 'targetId'>[],
): FilteredLinkSuggestions {
  if (!suggested) return { parties: [], deals: [] };
  const linkedPartyIds = new Set<string>();
  const linkedDealIds = new Set<string>();
  for (const link of links) {
    if (link.kind === 'party') linkedPartyIds.add(link.targetId);
    else if (link.kind === 'deal') linkedDealIds.add(link.targetId);
  }
  const seenParty = new Set<string>();
  const parties: MeetingLinkSuggested['parties'] = [];
  for (const party of suggested.parties) {
    if (linkedPartyIds.has(party.partyId) || seenParty.has(party.partyId)) continue;
    seenParty.add(party.partyId);
    parties.push(party);
  }
  const hasDeal = linkedDealIds.size > 0;
  const seenDeal = new Set<string>();
  const deals: MeetingLinkSuggested['deals'] = [];
  if (!hasDeal) {
    for (const deal of suggested.deals) {
      if (linkedDealIds.has(deal.dealId) || seenDeal.has(deal.dealId)) continue;
      seenDeal.add(deal.dealId);
      deals.push(deal);
    }
  }
  return { parties, deals };
}

function stripUnsafeInlineChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out;
}

/** Sanitizes a single-line plain-text value for clipboard output: removes control/bidi chars and raw UUIDs. */
export function sanitizeOrganizationInline(value: string | null | undefined): string {
  if (!value) return '';
  return scrubIds(stripUnsafeInlineChars(value)).replace(/\s+/gu, ' ').trim();
}

/** Formats linked context items as a UUID-free plain-text summary suitable for chat or email handoff. */
export function formatLinkedContextSummary(
  heading: string,
  items: readonly LinkedContextSummaryItem[],
): string {
  const lines: string[] = [];
  for (const item of items) {
    const kind = sanitizeOrganizationInline(item.kindLabel);
    const name = sanitizeOrganizationInline(item.displayName);
    if (name === '') continue;
    const line = kind !== '' ? `- ${kind}: ${name}` : `- ${name}`;
    if (!lines.includes(line)) lines.push(line);
  }
  if (lines.length === 0) return '';
  const cleanHeading = sanitizeOrganizationInline(heading);
  return cleanHeading !== '' ? `${cleanHeading}\n${lines.join('\n')}` : lines.join('\n');
}

/** Formats a suggested meeting title candidate as clean, UUID-free plain text for 1-click copy. */
export function formatTitleCandidateForCopy(title: string | null | undefined): string {
  return sanitizeOrganizationInline(title);
}

/**
 * Copies non-empty plain text using `copyText` (Clipboard API first, then `execCommand('copy')` on a temporary
 * off-screen readonly textarea).
 */
export async function copyOrganizationText(text: string, env?: CopyEnv): Promise<boolean> {
  if (text.trim() === '') return false;
  if (env) return copyText(text, env);
  const clipboard =
    typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? navigator.clipboard
      : undefined;
  const execCopy =
    typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body
      ? () => {
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.left = '-9999px';
          area.style.top = '0';
          document.body.appendChild(area);
          try {
            if (typeof area.focus === 'function') area.focus();
            if (typeof area.select === 'function') area.select();
            return typeof document.execCommand === 'function' && document.execCommand('copy');
          } finally {
            document.body.removeChild(area);
          }
        }
      : undefined;
  return copyText(text, { clipboard, execCopy });
}
