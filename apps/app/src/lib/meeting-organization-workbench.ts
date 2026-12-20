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

const VIETNAMESE_LOCALE_PATTERN = /^vi(?:[-_][a-z0-9]{1,8})*$/i;
const INLINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u180B-\u180E\u{E0000}-\u{E007F}]/gu;

function normalizeEntityId(id: string | null | undefined): string {
  if (typeof id !== 'string') return '';
  return id.trim().toLowerCase();
}

/** Picks the deterministic quick-label preset list matching the active UI locale. */
export function quickLabelPresetsForLocale(locale: string | null | undefined): readonly string[] {
  if (typeof locale !== 'string') return VN_SME_QUICK_LABEL_PRESETS.en;
  return VIETNAMESE_LOCALE_PATTERN.test(locale.trim())
    ? VN_SME_QUICK_LABEL_PRESETS.vi
    : VN_SME_QUICK_LABEL_PRESETS.en;
}

/** Returns remaining label slots for a meeting, clamped to a finite non-negative integer. */
export function remainingMeetingLabelSlots(existingCount: number, max: number = MEETING_LABELS_MAX): number {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(max)))
      : MEETING_LABELS_MAX;
  const safeExisting =
    typeof existingCount === 'number' && Number.isFinite(existingCount)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(existingCount)))
      : 0;
  return Math.max(0, safeMax - safeExisting);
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

/** Deduplicates deals by normalized `deal.id` across multiple linked contacts, preserving first-seen order. */
export function dedupeDealsById<T extends { id: string }>(deals: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const deal of deals) {
    const id = normalizeEntityId(deal.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(deal);
  }
  return out;
}

/** Deduplicates deals by normalized `id` and excludes any deal already linked to the meeting. */
export function filterUnlinkedDeals<T extends { id: string }>(
  deals: readonly T[],
  linkedDealIds: ReadonlySet<string>,
): T[] {
  const linked = new Set<string>();
  for (const rawId of linkedDealIds) {
    const id = normalizeEntityId(rawId);
    if (id !== '') linked.add(id);
  }
  return dedupeDealsById(deals).filter((deal) => !linked.has(normalizeEntityId(deal.id)));
}

/** Deduplicates contact search hits and annotates each row with whether it is already linked to the meeting. */
export function markLinkedParties<T extends { id: string }>(
  parties: readonly T[],
  linkedPartyIds: ReadonlySet<string>,
): Array<MarkedParty<T>> {
  const linked = new Set<string>();
  for (const rawId of linkedPartyIds) {
    const id = normalizeEntityId(rawId);
    if (id !== '') linked.add(id);
  }
  const seen = new Set<string>();
  const out: Array<MarkedParty<T>> = [];
  for (const party of parties) {
    const id = normalizeEntityId(party.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push({ party, alreadyLinked: linked.has(id) });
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
    const targetId = normalizeEntityId(link.targetId);
    if (targetId === '') continue;
    if (link.kind === 'party') linkedPartyIds.add(targetId);
    else if (link.kind === 'deal') linkedDealIds.add(targetId);
  }
  const seenParty = new Set<string>();
  const parties: MeetingLinkSuggested['parties'] = [];
  for (const party of suggested.parties) {
    const partyId = normalizeEntityId(party.partyId);
    if (partyId === '' || linkedPartyIds.has(partyId) || seenParty.has(partyId)) continue;
    seenParty.add(partyId);
    parties.push(party);
  }
  const hasDeal = linkedDealIds.size > 0;
  const seenDeal = new Set<string>();
  const deals: MeetingLinkSuggested['deals'] = [];
  if (!hasDeal) {
    for (const deal of suggested.deals) {
      const dealId = normalizeEntityId(deal.dealId);
      if (dealId === '' || linkedDealIds.has(dealId) || seenDeal.has(dealId)) continue;
      seenDeal.add(dealId);
      deals.push(deal);
    }
  }
  return { parties, deals };
}

function stripUnsafeInlineChars(value: string): string {
  return value.replace(INLINE_BREAK_PATTERN, ' ').replace(UNSAFE_UNICODE_PATTERN, '').normalize('NFC');
}

/** Sanitizes a single-line plain-text value for clipboard output: normalizes NFC and removes unsafe chars and raw UUIDs. */
export function sanitizeOrganizationInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubIds(stripUnsafeInlineChars(value)).replace(/\s+/gu, ' ').trim();
}

/** Formats linked context items as a UUID-free plain-text summary suitable for chat or email handoff. */
export function formatLinkedContextSummary(
  heading: string,
  items: readonly LinkedContextSummaryItem[],
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    const kind = sanitizeOrganizationInline(item.kindLabel);
    const name = sanitizeOrganizationInline(item.displayName);
    if (name === '') continue;
    const line = (kind !== '' ? `- ${kind}: ${name}` : `- ${name}`).normalize('NFC');
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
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
 * off-screen readonly textarea that restores prior keyboard focus).
 */
export async function copyOrganizationText(text: string, env?: CopyEnv): Promise<boolean> {
  if (typeof text !== 'string' || stripUnsafeInlineChars(text).trim() === '') return false;
  if (env) return copyText(text, env);
  let clipboard: CopyEnv['clipboard'];
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      clipboard = navigator.clipboard;
    }
  } catch {
    clipboard = undefined;
  }
  const execCopy =
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    document.body &&
    typeof document.body.appendChild === 'function'
      ? () => {
          const previousActive = document.activeElement as
            | (Element & { focus?: ((options?: FocusOptions) => void) | undefined; isConnected?: boolean | undefined })
            | null
            | undefined;
          const area = document.createElement('textarea');
          area.value = text;
          if (typeof area.setAttribute === 'function') {
            area.setAttribute('readonly', '');
            area.setAttribute('aria-hidden', 'true');
          }
          area.tabIndex = -1;
          area.style.position = 'fixed';
          area.style.left = '-9999px';
          area.style.top = '0';
          let appended = false;
          try {
            document.body.appendChild(area);
            appended = true;
            if (typeof area.focus === 'function') area.focus({ preventScroll: true });
            if (typeof area.select === 'function') area.select();
            return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
          } finally {
            if (appended) {
              try {
                if (typeof area.remove === 'function') {
                  area.remove();
                } else if (area.parentNode && typeof area.parentNode.removeChild === 'function') {
                  area.parentNode.removeChild(area);
                }
              } catch {
                // Ignore cleanup errors if the temporary node was already detached.
              }
            }
            if (
              appended &&
              previousActive &&
              previousActive !== area &&
              previousActive !== document.body &&
              previousActive.isConnected !== false &&
              typeof previousActive.focus === 'function'
            ) {
              try {
                previousActive.focus({ preventScroll: true });
              } catch {
                // Ignore focus restoration errors on detached or non-focusable elements.
              }
            }
          }
        }
      : undefined;
  return copyText(text, { clipboard, execCopy });
}
